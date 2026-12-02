import { Router } from "express";
import { randomUUID } from "node:crypto";
import multer from "multer";
import { z } from "zod";
import pool from "../config/database_connection";
import { getAdminActor, logActivity, recordUploadEvent } from "../helpers/activityLog";
import { verifyAdminToken, verifyPlayerToken, type AuthenticatedRequest } from "../middlewares/authentication_middleware";
import { recordCoinTransaction } from "../services/coin_service";
import { generateQuestionDrafts } from "../services/ai_question_service";
import { destroyMediaQuietly, StoredMedia, uploadMedia } from "../services/cloudinary_media_service";
import { assertResourceUrls, destroyOnlyUnmanaged, registerImageResource } from "../helpers/resourceLibrary";
import { cleanRichText, plainText } from "../helpers/htmlSanitizer";

const router = Router();
const allowedMimeTypes: Record<string, string> = {
  "text/csv": ".csv", "application/csv": ".csv", "application/vnd.ms-excel": ".csv",
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/ogg": ".ogg",
  "video/mp4": ".mp4", "video/webm": ".webm",
  "application/pdf": ".pdf",
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, done) => allowedMimeTypes[file.mimetype] ? done(null, true) : done(new Error("Unsupported media type.")),
});
const isValidImageBuffer = (file: Express.Multer.File) => {
  if (!file.mimetype.startsWith("image/")) return true;
  const bytes = file.buffer;
  if (file.mimetype === "image/jpeg") return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (file.mimetype === "image/png") return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (file.mimetype === "image/gif") return ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"));
  if (file.mimetype === "image/webp") return bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
};
const fields = [{ name: "questionMedia", maxCount: 1 }, ...Array.from({ length: 4 }, (_, index) => ({ name: `optionMedia${index}`, maxCount: 1 }))];
const shapeSchema = z.object({ type: z.enum(["circle", "square", "rectangle", "triangle", "star", "hexagon"]), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).nullable().optional();
const optionSchema = z.object({ text: z.string().trim().max(5000), isCorrect: z.boolean(), mediaType: z.enum(["image", "audio", "video", "document"]).nullable().optional(), mediaUrl: z.string().url().nullable().optional(), shape: shapeSchema });
const bodySchema = z.object({
  questionText: z.string().trim().max(10000).default(""), explanation: z.string().trim().max(5000).default(""), shape: z.string().default("null").transform((value, ctx) => { try { return shapeSchema.parse(JSON.parse(value)); } catch { ctx.addIssue({ code: "custom", message: "Invalid question shape." }); return z.NEVER; } }),
  ageGroupId: z.string().uuid().optional(), categoryId: z.string().uuid().optional(), levelId: z.string().uuid().optional(), learningLevelId: z.string().uuid().optional(),
  status: z.enum(["draft", "published"]).default("published"),
  isMagic: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  magicRewardCoins: z.coerce.number().int().min(0).max(1000000).default(0),
  isPopup: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  popupRewardCoins: z.coerce.number().int().min(0).max(1000000).default(0),
  popupMaxParticipants: z.preprocess((value) => value === "" || value === undefined || value === null ? null : Number(value), z.number().int().min(1).max(10000000).nullable()).default(null),
  popupAudience: z.enum(["new_users", "all_users"]).default("all_users"),
  popupActive: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  readAloud: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  questionMediaType: z.enum(["", "image", "audio", "video", "document"]).default(""),
  questionResourceUrl: z.string().url().optional(),
  options: z.string().transform((value, ctx) => { try { return z.array(optionSchema).length(4).parse(JSON.parse(value)); } catch { ctx.addIssue({ code: "custom", message: "Four valid options are required." }); return z.NEVER; } }),
}).refine((value) => Boolean(value.learningLevelId) || Boolean(value.ageGroupId && value.categoryId && value.levelId), { message: "Select a valid question placement." })
  .refine((value) => value.isMagic ? value.magicRewardCoins > 0 : value.magicRewardCoins === 0, { message: "Magic questions need a coin reward; regular questions must have no magic reward." })
  .refine((value) => value.isPopup ? value.popupRewardCoins > 0 && (!value.popupActive || value.status === "published") : value.popupRewardCoins === 0 && !value.popupActive, { message: "Promotional questions need a reward; active campaigns must be published." });
const bulkHeaderNames = ["Questions", "Option A", "Option B", "Option C", "Option D", "Correct Answer", "Answer Explanation"] as const;
const bulkQuestionSchema = z.object({
  question: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(180)).length(4),
  correctAnswer: z.number().int().min(0).max(3),
  explanation: z.string().trim().max(5000),
});
const storeFiles = async (fileMap: Record<string, Express.Multer.File[]>) => {
  const entries = await Promise.all(Object.entries(fileMap).map(async ([field, files]) => [field, await Promise.all(files.map((file) => uploadMedia(file)))] as const));
  return Object.fromEntries(entries) as Record<string, StoredMedia[]>;
};
const storedMedia = (fileMap: Record<string, StoredMedia[]>, field: string) => fileMap[field]?.[0];
const cleanupStored = (fileMap: Record<string, StoredMedia[]>) => Promise.all(Object.values(fileMap).flat().map(destroyMediaQuietly));
const generationSchema = z.object({
  ageGroupId: z.string().uuid(), categoryId: z.string().uuid(), levelId: z.string().uuid(),
  count: z.number().int().min(1).max(20).default(5),
  guidance: z.string().trim().max(2000).default(""),
});

const parseCsv = (source: string) => {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"') {
      if (quoted && source[index + 1] === '"') { cell += '"'; index += 1; }
      else quoted = !quoted;
    } else if (character === "," && !quoted) { row.push(cell.trim()); cell = ""; }
    else if ((character === "\n" || character === "\r") && !quoted) {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell.trim()); cell = "";
      if (row.some((value) => value)) rows.push(row);
      row = [];
    } else cell += character;
  }
  if (cell || row.length) { row.push(cell.trim()); if (row.some((value) => value)) rows.push(row); }
  return rows;
};

const parseBulkQuestions = (source: string) => {
  const rows = parseCsv(source).map((row) => row.map((value) => value.replace(/^\uFEFF/, "")));
  if (!rows.length) return { errors: ["The CSV file is empty."], questions: [] };
  const headers = rows[0]!.map((value) => value.trim().toLowerCase());
  const expected = bulkHeaderNames.map((value) => value.toLowerCase());
  if (headers.length !== expected.length || headers.some((value, index) => value !== expected[index])) {
    return { errors: [`The CSV headers must be: ${bulkHeaderNames.join(", ")}.`], questions: [] };
  }
  const errors: string[] = [];
  const questions = rows.slice(1).map((row, index) => {
    const line = index + 2;
    if (row.length !== 7) { errors.push(`Row ${line} must contain exactly seven columns.`); return null; }
    const correct = row[5]!.trim().toLowerCase().replace(/\s+/g, " ");
    const correctIndex = ["option a", "option b", "option c", "option d"].indexOf(correct);
    if (correctIndex < 0) { errors.push(`Row ${line} has an invalid Correct Answer. Use Option A, Option B, Option C, or Option D.`); return null; }
    const parsed = bulkQuestionSchema.safeParse({ question: row[0], options: row.slice(1, 5), correctAnswer: correctIndex, explanation: row[6] });
    if (!parsed.success) { errors.push(`Row ${line} has a missing or overly long question/option.`); return null; }
    return parsed.data;
  }).filter(Boolean) as Array<z.infer<typeof bulkQuestionSchema>>;
  if (!questions.length && !errors.length) errors.push("The CSV contains no question rows.");
  return { errors, questions };
};

router.post("/admin/questions/bulk", verifyAdminToken, upload.single("file"), async (req: AuthenticatedRequest, res) => {
  const placement = z.object({
    ageGroupId: z.string().uuid().optional(), categoryId: z.string().uuid().optional(), levelId: z.string().uuid().optional(), learningLevelId: z.string().uuid().optional(),
    status: z.enum(["draft", "published"]).default("published"),
    isMagic: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
    magicRewardCoins: z.coerce.number().int().min(0).max(1000000).default(0),
  }).refine((value) => Boolean(value.learningLevelId) || Boolean(value.ageGroupId && value.categoryId && value.levelId), { message: "Select a valid question placement." })
    .refine((value) => value.isMagic ? value.magicRewardCoins > 0 : value.magicRewardCoins === 0, { message: "Magic questions need a coin reward; regular questions must have no magic reward." }).safeParse(req.body);
  if (!placement.success) return res.status(400).json({ success: false, message: "Select a valid CEDU or CEDU-LEARN level." });
  if (!req.file) return res.status(400).json({ success: false, message: "Choose a CSV file to upload." });
  const parsed = parseBulkQuestions(req.file.buffer.toString("utf8"));
  if (parsed.errors.length) return res.status(400).json({ success: false, errors: parsed.errors });
  let hierarchy;
  try {
    hierarchy = placement.data.learningLevelId
      ? await pool.query("SELECT 1 FROM learning_items WHERE id=$1 AND item_type='level'", [placement.data.learningLevelId])
      : await pool.query("SELECT 1 FROM game_levels l JOIN game_categories c ON c.id=l.category_id WHERE l.id=$1 AND c.id=$2 AND c.age_group_id=$3", [placement.data.levelId, placement.data.categoryId, placement.data.ageGroupId]);
  } catch (error: any) {
    console.error("Bulk question placement lookup failed", error);
    if (["42P01", "42703"].includes(error?.code)) return res.status(503).json({ success: false, message: "The backend database is missing the question tables or columns. Run npm run migrate, then redeploy the backend." });
    throw error;
  }
  if (!hierarchy.rowCount) return res.status(400).json({ success: false, message: "The selected learning placement does not match." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const question of parsed.questions) {
      const inserted = await client.query(
        `INSERT INTO questions(age_group_id,category_id,level_id,learning_level_id,question_text,explanation,status,is_magic,magic_reward_coins)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [placement.data.ageGroupId || null, placement.data.categoryId || null, placement.data.levelId || null, placement.data.learningLevelId || null, cleanRichText(question.question), question.explanation, placement.data.status, placement.data.isMagic, placement.data.magicRewardCoins],
      );
      for (let index = 0; index < question.options.length; index += 1) {
        await client.query(
          `INSERT INTO question_options(question_id,option_order,option_text,is_correct) VALUES($1,$2,$3,$4)`,
          [inserted.rows[0].id, index, cleanRichText(question.options[index]!), index === question.correctAnswer],
        );
      }
    }
    await client.query("COMMIT");
    const actor = await getAdminActor(req);
    await Promise.all([
      logActivity({ eventType: "content.questions_bulk_created", title: "Questions uploaded in bulk", description: `${parsed.questions.length} questions were uploaded`, actorId: actor.actorId, actorName: actor.actorName, metadata: { questionCount: parsed.questions.length } }),
      recordUploadEvent({ ...actor, uploadType: "bulk_questions", questionCount: parsed.questions.length }),
    ]);
    return res.status(201).json({ success: true, count: parsed.questions.length, message: `${parsed.questions.length} questions uploaded successfully.` });
  } catch (error: any) {
    await client.query("ROLLBACK");
    console.error("Bulk question upload failed", error);
    if (["42P01", "42703"].includes(error?.code)) return res.status(503).json({ success: false, message: "The backend database is missing the question tables or columns. Run npm run migrate, then redeploy the backend." });
    throw error;
  } finally { client.release(); }
});

router.post("/admin/questions/ai/generate", verifyAdminToken, async (req, res) => {
  const parsed = generationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || "Invalid generation request." });
  const data = parsed.data;
  const hierarchy = await pool.query(
    `SELECT a.name age_group_name,a.min_age,a.max_age,c.name category_name,c.description category_description,
      l.name level_name,l.level_number,l.description level_description
     FROM age_groups a JOIN game_categories c ON c.age_group_id=a.id JOIN game_levels l ON l.category_id=c.id
     WHERE a.id=$1 AND c.id=$2 AND l.id=$3`,
    [data.ageGroupId, data.categoryId, data.levelId],
  );
  const context = hierarchy.rows[0];
  if (!context) return res.status(400).json({ success: false, message: "The selected age group, category, and level do not match." });
  try {
    const generated = await generateQuestionDrafts({
      count: data.count, guidance: data.guidance,
      ageGroupName: context.age_group_name, minAge: Number(context.min_age), maxAge: Number(context.max_age),
      categoryName: context.category_name, categoryDescription: context.category_description || "",
      levelName: context.level_name, levelNumber: Number(context.level_number), levelDescription: context.level_description || "",
    });
    await logActivity({ eventType: "content.questions_ai_generated", title: "AI question drafts generated", description: `${generated.questions.length} drafts generated for ${context.level_name}`, metadata: { levelId: data.levelId, count: generated.questions.length, responseId: generated.responseId } });
    return res.json({ success: true, questions: generated.questions });
  } catch (error: any) {
    return res.status(error.status || 500).json({ success: false, message: error.message || "Questions could not be generated." });
  }
});

router.post("/admin/questions", verifyAdminToken, upload.fields(fields), async (req: AuthenticatedRequest, res) => {
  const fileMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
  if (Object.values(fileMap).flat().some((file) => !isValidImageBuffer(file))) return res.status(400).json({ success: false, message: "One of the selected image files is invalid." });
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, errors: parsed.error.issues });
  const data = parsed.data;
  const questionFile = fileMap.questionMedia?.[0];
  const questionText = cleanRichText(data.questionText);
  const optionTexts = data.options.map((option) => cleanRichText(option.text));
  if (!plainText(questionText) && !questionFile && !data.questionResourceUrl && !data.shape) return res.status(400).json({ success: false, message: "Question text, media, or a shape is required." });
  if (data.options.filter((option) => option.isCorrect).length !== 1) return res.status(400).json({ success: false, message: "Exactly one option must be correct." });
  if (data.options.some((option, index) => !plainText(optionTexts[index] || "") && !fileMap[`optionMedia${index}`]?.[0] && !option.mediaUrl && !option.shape)) return res.status(400).json({ success: false, message: "Every option needs text, media, or a shape." });
  const client = await pool.connect();
  let cloudFiles: Record<string, StoredMedia[]> = {};
  let committed = false;
  try {
    await client.query("BEGIN");
    const hierarchy = data.learningLevelId ? await client.query(`SELECT 1 FROM learning_items WHERE id=$1 AND item_type='level'`, [data.learningLevelId]) : await client.query(`SELECT 1 FROM game_levels l JOIN game_categories c ON c.id=l.category_id WHERE l.id=$1 AND c.id=$2 AND c.age_group_id=$3`, [data.levelId, data.categoryId, data.ageGroupId]);
    if (!hierarchy.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, message: "The selected age group, category, and level do not match." }); }
    await assertResourceUrls(client, [data.questionResourceUrl, ...data.options.map((option) => option.mediaUrl)]);
    cloudFiles = await storeFiles(fileMap);
    await Promise.all(Object.keys(fileMap).map((field) => registerImageResource(storedMedia(cloudFiles, field), fileMap[field]?.[0], client)));
    const campaignId = data.popupActive ? randomUUID() : null;
    const activatedAt = data.popupActive ? new Date() : null;
    const inserted = await client.query(`INSERT INTO questions(age_group_id,category_id,level_id,learning_level_id,question_text,explanation,media_url,media_type,status,read_aloud,shape_type,shape_color,is_magic,magic_reward_coins,is_popup,popup_reward_coins,popup_max_participants,popup_audience,popup_active,popup_campaign_id,popup_activated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING *`, [data.ageGroupId||null, data.categoryId||null, data.levelId||null, data.learningLevelId||null, questionText, data.explanation, storedMedia(cloudFiles, "questionMedia")?.url || data.questionResourceUrl || null, questionFile || data.questionResourceUrl ? data.questionMediaType : null, data.status, data.readAloud, data.shape?.type || null, data.shape?.color || null, data.isMagic, data.magicRewardCoins, data.isPopup, data.isPopup ? data.popupRewardCoins : 0, data.isPopup ? data.popupMaxParticipants : null, data.popupAudience, data.popupActive, campaignId, activatedAt]);
    for (let index = 0; index < data.options.length; index += 1) {
      const option = data.options[index]!; const file = fileMap[`optionMedia${index}`]?.[0];
      await client.query(`INSERT INTO question_options(question_id,option_order,option_text,media_url,media_type,is_correct,shape_type,shape_color) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [inserted.rows[0].id, index, optionTexts[index], storedMedia(cloudFiles, `optionMedia${index}`)?.url || option.mediaUrl || null, file || option.mediaUrl ? option.mediaType : null, option.isCorrect, option.shape?.type || null, option.shape?.color || null]);
    }
    await client.query("COMMIT");
    committed = true;
    const actor = await getAdminActor(req);
    const imageCount = Object.values(fileMap).flat().filter((file) => file.mimetype.startsWith("image/")).length;
    await Promise.all([
      logActivity({ eventType: "content.question_created", title: "Question created", description: `A ${data.status} question was added`, actorId: actor.actorId, actorName: actor.actorName, metadata: { questionCount: 1, imageCount } }),
      recordUploadEvent({ ...actor, uploadType: "question", questionCount: 1, imageCount }),
    ]);
    return res.status(201).json({ success: true, question: inserted.rows[0] });
  } catch (error) { if (!committed) { await client.query("ROLLBACK"); await cleanupStored(cloudFiles); } throw error; } finally { client.release(); }
});

router.get("/admin/questions", verifyAdminToken, async (req, res) => {
  const pageSize = 15;
  const requestedPage = Number.parseInt(String(req.query.page || "1"), 10);
  const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const search = String(req.query.search || "").trim();
  const kind = String(req.query.kind || "all");
  const campaignStatus = String(req.query.campaignStatus || "all");
  if (!["all", "popup", "magic"].includes(kind)) return res.status(400).json({ success: false, message: "Invalid question type filter." });
  if (!["all", "active", "inactive"].includes(campaignStatus)) return res.status(400).json({ success: false, message: "Invalid campaign status filter." });
  const offset = (page - 1) * pageSize;
  const conditions: string[] = [];
  const filterValues: unknown[] = [];
  if (search) {
    filterValues.push(`%${search}%`);
    const searchParameter = `$${filterValues.length}`;
    conditions.push(`(q.question_text ILIKE ${searchParameter} OR c.name ILIKE ${searchParameter} OR l.name ILIKE ${searchParameter} OR li.title ILIKE ${searchParameter} OR q.status ILIKE ${searchParameter})`);
  }
  if (kind === "popup") conditions.push("q.is_popup=true");
  if (kind === "magic") conditions.push("q.is_magic=true");
  if (campaignStatus !== "all") {
    conditions.push("q.is_popup=true");
    conditions.push(`q.popup_active=${campaignStatus === "active" ? "true" : "false"}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const listValues = [...filterValues, pageSize, offset];
  const limitParameter = `$${filterValues.length + 1}`;
  const offsetParameter = `$${filterValues.length + 2}`;
  const from = "FROM questions q LEFT JOIN game_categories c ON c.id=q.category_id LEFT JOIN game_levels l ON l.id=q.level_id LEFT JOIN learning_items li ON li.id=q.learning_level_id";

  const [result, countResult] = await Promise.all([
    pool.query(`SELECT q.id,q.question_text,q.status,q.is_magic,q.magic_reward_coins,q.is_popup,q.popup_reward_coins,q.popup_audience,q.popup_active,q.created_at,q.age_group_id,q.category_id,q.level_id,q.learning_level_id,li.program_id learning_program_id,c.name category_name,COALESCE(l.name,li.title) level_name,l.level_number ${from} ${where} ORDER BY q.created_at DESC,q.id DESC LIMIT ${limitParameter} OFFSET ${offsetParameter}`, listValues),
    pool.query(`SELECT COUNT(*)::int total ${from} ${where}`, filterValues),
  ]);
  const total = countResult.rows[0]?.total || 0;

  return res.json({
    success: true,
    questions: result.rows.map((row: Record<string, any>) => ({ id: row.id, text: plainText(row.question_text) || "Visual question", status: row.status, isMagic: row.is_magic, magicRewardCoins: row.magic_reward_coins, isPopup: row.is_popup, popupRewardCoins: row.popup_reward_coins, popupAudience: row.popup_audience, popupActive: row.popup_active, createdAt: row.created_at, ageGroupId: row.age_group_id, categoryId: row.category_id, category: row.category_name || "CEDU-LEARN", levelId: row.level_id, learningLevelId: row.learning_level_id, learningProgramId: row.learning_program_id, level: row.level_name || "Learning level", levelNumber: row.level_number })),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  });
});

router.get("/admin/questions/:id", verifyAdminToken, async (req, res) => {
  const result = await pool.query(`SELECT q.*,COALESCE(json_agg(json_build_object('id',o.id,'text',o.option_text,'mediaUrl',o.media_url,'mediaType',o.media_type,'isCorrect',o.is_correct,'shapeType',o.shape_type,'shapeColor',o.shape_color) ORDER BY o.option_order) FILTER (WHERE o.id IS NOT NULL),'[]') options FROM questions q LEFT JOIN question_options o ON o.question_id=q.id WHERE q.id=$1 GROUP BY q.id`, [req.params.id]);
  const row = result.rows[0];
  if (!row) return res.status(404).json({ success: false, message: "Question not found." });
  return res.json({ success: true, question: { id: row.id, ageGroupId: row.age_group_id, categoryId: row.category_id, levelId: row.level_id, learningLevelId: row.learning_level_id, text: cleanRichText(String(row.question_text || "")), explanation: row.explanation, mediaUrl: row.media_url, mediaType: row.media_type, readAloud: row.read_aloud, shapeType: row.shape_type, shapeColor: row.shape_color, status: row.status, isMagic: row.is_magic, magicRewardCoins: row.magic_reward_coins, isPopup: row.is_popup, popupRewardCoins: row.popup_reward_coins, popupMaxParticipants: row.popup_max_participants, popupAudience: row.popup_audience, popupActive: row.popup_active, options: row.options } });
});

router.put("/admin/questions/:id", verifyAdminToken, upload.fields(fields), async (req, res) => {
  const fileMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
  if (Object.values(fileMap).flat().some((file) => !isValidImageBuffer(file))) return res.status(400).json({ success: false, message: "One of the selected image files is invalid." });
  const parsed = bodySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, errors: parsed.error.issues });
  const data = parsed.data;
  const questionText = cleanRichText(data.questionText);
  const optionTexts = data.options.map((option) => cleanRichText(option.text));
  const removeMedia = new Set(String(req.body.removeMedia || "").split(",").filter(Boolean));
  const client = await pool.connect();
  let cloudFiles: Record<string, StoredMedia[]> = {};
  const replacedUrls: string[] = [];
  let committed = false;
  try {
    await client.query("BEGIN");
    const current = await client.query(`SELECT q.media_url,q.media_type,q.is_magic,q.magic_reward_coins,q.is_popup,q.popup_reward_coins,q.popup_max_participants,q.popup_audience,q.popup_active,q.popup_campaign_id,q.popup_activated_at,COALESCE(json_agg(json_build_object('order',o.option_order,'mediaUrl',o.media_url,'mediaType',o.media_type) ORDER BY o.option_order) FILTER (WHERE o.id IS NOT NULL),'[]') options FROM questions q LEFT JOIN question_options o ON o.question_id=q.id WHERE q.id=$1 GROUP BY q.id`, [req.params.id]);
    if (!current.rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "Question not found." }); }
    const hierarchy = data.learningLevelId ? await client.query(`SELECT 1 FROM learning_items WHERE id=$1 AND item_type='level'`, [data.learningLevelId]) : await client.query(`SELECT 1 FROM game_levels l JOIN game_categories c ON c.id=l.category_id WHERE l.id=$1 AND c.id=$2 AND c.age_group_id=$3`, [data.levelId, data.categoryId, data.ageGroupId]);
    if (!hierarchy.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, message: "The selected age group, category, and level do not match." }); }
    await assertResourceUrls(client, [data.questionResourceUrl, ...data.options.map((option) => option.mediaUrl)]);
    cloudFiles = await storeFiles(fileMap);
    await Promise.all(Object.keys(fileMap).map((field) => registerImageResource(storedMedia(cloudFiles, field), fileMap[field]?.[0], client)));
    const questionFile = fileMap.questionMedia?.[0];
    const questionMediaUrl = questionFile ? storedMedia(cloudFiles, "questionMedia")?.url : data.questionResourceUrl || (removeMedia.has("question") ? null : current.rows[0].media_url);
    if ((questionFile || data.questionResourceUrl || removeMedia.has("question")) && current.rows[0].media_url && current.rows[0].media_url !== questionMediaUrl) replacedUrls.push(current.rows[0].media_url);
    const questionMediaType = questionFile || data.questionResourceUrl ? data.questionMediaType : removeMedia.has("question") ? null : current.rows[0].media_type;
    if (!plainText(questionText) && !questionMediaUrl && !data.shape) { await client.query("ROLLBACK"); await cleanupStored(cloudFiles); return res.status(400).json({ success: false, message: "Question text, media, or a shape is required." }); }
    if (data.options.filter((option) => option.isCorrect).length !== 1) { await client.query("ROLLBACK"); await cleanupStored(cloudFiles); return res.status(400).json({ success: false, message: "Exactly one option must be correct." }); }
    const magicSettingsProvided = Object.prototype.hasOwnProperty.call(req.body, "isMagic") || Object.prototype.hasOwnProperty.call(req.body, "magicRewardCoins");
    const isMagic = magicSettingsProvided ? data.isMagic : Boolean(current.rows[0].is_magic);
    const magicRewardCoins = magicSettingsProvided ? data.magicRewardCoins : Number(current.rows[0].magic_reward_coins || 0);
    const popupSettingsProvided = ["isPopup", "popupRewardCoins", "popupMaxParticipants", "popupAudience", "popupActive"].some((key) => Object.prototype.hasOwnProperty.call(req.body, key));
    const isPopup = popupSettingsProvided ? data.isPopup : Boolean(current.rows[0].is_popup);
    const popupRewardCoins = isPopup ? (popupSettingsProvided ? data.popupRewardCoins : Number(current.rows[0].popup_reward_coins || 0)) : 0;
    const popupMaxParticipants = isPopup ? (Object.prototype.hasOwnProperty.call(req.body, "popupMaxParticipants") ? data.popupMaxParticipants : current.rows[0].popup_max_participants) : null;
    const popupAudience = popupSettingsProvided ? data.popupAudience : current.rows[0].popup_audience;
    let popupActive = isPopup && data.status === "published" && (popupSettingsProvided ? data.popupActive : Boolean(current.rows[0].popup_active));
    if (popupActive && popupRewardCoins < 1) { await client.query("ROLLBACK"); return res.status(400).json({ success: false, message: "An active promotional question needs a coin reward." }); }
    const wasActive = Boolean(current.rows[0].popup_active);
    let campaignId = popupActive ? (wasActive ? current.rows[0].popup_campaign_id : randomUUID()) : null;
    const activatedAt = popupActive ? (wasActive ? current.rows[0].popup_activated_at : new Date()) : null;
    if (popupActive && popupMaxParticipants !== null) {
      const participants = await client.query("SELECT COUNT(DISTINCT user_id)::int count FROM popup_question_answers WHERE campaign_id=$1", [campaignId]);
      if (Number(participants.rows[0]?.count || 0) >= Number(popupMaxParticipants)) { popupActive = false; campaignId = null; }
    }
    await client.query(`UPDATE questions SET age_group_id=$1,category_id=$2,level_id=$3,learning_level_id=$4,question_text=$5,explanation=$6,media_url=$7,media_type=$8,status=$9,read_aloud=$10,shape_type=$11,shape_color=$12,is_magic=$13,magic_reward_coins=$14,is_popup=$15,popup_reward_coins=$16,popup_max_participants=$17,popup_audience=$18,popup_active=$19,popup_campaign_id=$20,popup_activated_at=$21,updated_at=NOW() WHERE id=$22`, [data.ageGroupId||null,data.categoryId||null,data.levelId||null,data.learningLevelId||null,questionText,data.explanation,questionMediaUrl,questionMediaType,data.status,data.readAloud,data.shape?.type||null,data.shape?.color||null,isMagic,magicRewardCoins,isPopup,popupRewardCoins,popupMaxParticipants,popupAudience,popupActive,campaignId,popupActive ? activatedAt : null,req.params.id]);
    await client.query("UPDATE question_options SET is_correct=false WHERE question_id=$1", [req.params.id]);
    for (let index = 0; index < 4; index += 1) {
      const option = data.options[index]!; const file = fileMap[`optionMedia${index}`]?.[0]; const existing = current.rows[0].options[index] || {};
      const optionMediaUrl = file ? storedMedia(cloudFiles, `optionMedia${index}`)?.url : option.mediaUrl || (removeMedia.has(`option${index}`) ? null : existing.mediaUrl);
      if ((file || option.mediaUrl || removeMedia.has(`option${index}`)) && existing.mediaUrl && existing.mediaUrl !== optionMediaUrl) replacedUrls.push(existing.mediaUrl);
      const optionMediaType = file || option.mediaUrl ? option.mediaType : removeMedia.has(`option${index}`) ? null : existing.mediaType;
      if (!plainText(optionTexts[index] || "") && !optionMediaUrl && !option.shape) { await client.query("ROLLBACK"); await cleanupStored(cloudFiles); return res.status(400).json({ success: false, message: `Option ${index + 1} needs text, media, or a shape.` }); }
      await client.query(`UPDATE question_options SET option_text=$1,media_url=$2,media_type=$3,is_correct=$4,shape_type=$5,shape_color=$6 WHERE question_id=$7 AND option_order=$8`, [optionTexts[index],optionMediaUrl,optionMediaType,option.isCorrect,option.shape?.type||null,option.shape?.color||null,req.params.id,index]);
    }
    await client.query("COMMIT");
    committed = true;
    await Promise.all((await destroyOnlyUnmanaged(replacedUrls)).map(destroyMediaQuietly));
    await logActivity({ eventType: "content.question_updated", title: "Question updated", description: "An existing question was updated" });
    return res.json({ success: true, message: "Question updated." });
  } catch (error) { if (!committed) { await client.query("ROLLBACK"); await cleanupStored(cloudFiles); } throw error; } finally { client.release(); }
});

router.delete("/admin/questions/:id", verifyAdminToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const files = await client.query(`SELECT media_url FROM questions WHERE id=$1 UNION ALL SELECT media_url FROM question_options WHERE question_id=$1`, [req.params.id]);
    const deleted = await client.query("DELETE FROM questions WHERE id=$1 RETURNING id", [req.params.id]);
    if (!deleted.rows[0]) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "Question not found." }); }
    await client.query("COMMIT");
    const unmanaged = await destroyOnlyUnmanaged(files.rows.map((fileRow: { media_url: string | null }) => fileRow.media_url || ""));
    await Promise.all(unmanaged.map(destroyMediaQuietly));
    await logActivity({ eventType: "content.question_deleted", title: "Question deleted", description: "A question was deleted" });
    return res.json({ success: true, message: "Question deleted." });
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
});

router.get("/admin/levels/:levelId/questions", verifyAdminToken, async (req, res) => {
  const result = await pool.query(`SELECT q.id,q.question_text,q.explanation,q.media_url,q.media_type,q.shape_type,q.shape_color,q.status,q.is_magic,q.magic_reward_coins,q.is_popup,q.popup_reward_coins,q.popup_audience,q.popup_active,q.created_at,l.name level_name,l.level_number,l.points_per_question,l.time_limit_seconds,COALESCE(json_agg(json_build_object('id',o.id,'text',o.option_text,'mediaUrl',o.media_url,'mediaType',o.media_type,'isCorrect',o.is_correct,'shapeType',o.shape_type,'shapeColor',o.shape_color) ORDER BY o.option_order) FILTER (WHERE o.id IS NOT NULL),'[]') options FROM questions q JOIN game_levels l ON l.id=q.level_id LEFT JOIN question_options o ON o.question_id=q.id WHERE q.level_id=$1 GROUP BY q.id,l.name,l.level_number,l.points_per_question,l.time_limit_seconds ORDER BY q.created_at DESC`, [req.params.levelId]);
  const level = await pool.query("SELECT id,name,level_number,description,points_per_question,time_limit_seconds FROM game_levels WHERE id=$1", [req.params.levelId]);
  if (!level.rows[0]) return res.status(404).json({ success: false, message: "Level not found." });
  return res.json({ success: true, level: level.rows[0], questions: result.rows.map((row: Record<string, unknown>) => ({ id: row.id, text: cleanRichText(String(row.question_text || "")), explanation: row.explanation, mediaUrl: row.media_url, mediaType: row.media_type, shapeType: row.shape_type, shapeColor: row.shape_color, status: row.status, isMagic: row.is_magic, magicRewardCoins: row.magic_reward_coins, isPopup: row.is_popup, popupRewardCoins: row.popup_reward_coins, popupAudience: row.popup_audience, popupActive: row.popup_active, createdAt: row.created_at, points: row.points_per_question, timeLimit: row.time_limit_seconds, options: row.options })) });
});

router.get("/catalog/levels/:levelId/questions", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const result = await pool.query(`WITH settings AS (SELECT id,points_per_question,time_limit_seconds,questions_per_play FROM game_levels WHERE id=$1 UNION ALL SELECT id,points_per_question,time_limit_seconds,questions_per_play FROM learning_items WHERE id=$1 AND item_type='level' LIMIT 1), selected AS (SELECT q.* FROM questions q,settings s WHERE (q.level_id=s.id OR q.learning_level_id=s.id) AND q.status='published' ORDER BY random() LIMIT (SELECT questions_per_play FROM settings)) SELECT q.id,q.question_text,q.explanation,q.media_url,q.media_type,q.read_aloud,q.shape_type,q.shape_color,q.is_magic,q.magic_reward_coins,EXISTS(SELECT 1 FROM magic_question_claims mc WHERE mc.user_id=$2 AND mc.question_id=q.id) magic_reward_claimed,s.points_per_question,s.time_limit_seconds,COALESCE(json_agg(json_build_object('id',o.id,'text',o.option_text,'mediaUrl',o.media_url,'mediaType',o.media_type,'isCorrect',o.is_correct,'shapeType',o.shape_type,'shapeColor',o.shape_color) ORDER BY o.option_order) FILTER (WHERE o.id IS NOT NULL),'[]') options FROM selected q CROSS JOIN settings s LEFT JOIN question_options o ON o.question_id=q.id GROUP BY q.id,q.question_text,q.explanation,q.media_url,q.media_type,q.read_aloud,q.shape_type,q.shape_color,q.is_magic,q.magic_reward_coins,s.points_per_question,s.time_limit_seconds ORDER BY random()`, [req.params.levelId, req.user!.id]);
  if (!result.rowCount) return res.json({ success: true, questions: [] });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const stateResult = await client.query("SELECT u.coins_count,u.lives_remaining,s.max_lives,s.refill_coin_cost FROM users u CROSS JOIN gameplay_settings s WHERE u.id=$1 AND s.id=1 FOR UPDATE OF u", [req.user!.id]);
    const state = stateResult.rows[0];
    if (!state) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "Player gameplay settings could not be loaded." }); }
    if (Number(state.lives_remaining) <= 0) {
      if (Number(state.coins_count) < Number(state.refill_coin_cost)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, code: "NO_LIVES", message: "You have no lives remaining and not enough coins to refill them. Please wait for lives to restore or get more coins.", livesRemaining: 0, coinBalance: Number(state.coins_count), maxLives: Number(state.max_lives), refillCoinCost: Number(state.refill_coin_cost) });
      }
      const refill = await recordCoinTransaction({ userId: req.user!.id, type: "deduction", amount: Number(state.refill_coin_cost), description: `Automatic refill to ${state.max_lives} lives before starting a game`, reference: `life-refill:game-start:${randomUUID()}`, metadata: { levelId: req.params.levelId, kind: "game_start_refill" } }, client);
      await client.query("UPDATE users SET lives_remaining=$1,updated_at=NOW() WHERE id=$2", [state.max_lives, req.user!.id]);
      await client.query("COMMIT");
      return res.json({ success: true, gameplay: { livesRemaining: Number(state.max_lives), maxLives: Number(state.max_lives), coinBalance: Number(refill.balance_after), refilled: true }, questions: result.rows.map((row: Record<string, any>) => ({ id: row.id, text: cleanRichText(String(row.question_text || "")), explanation: row.explanation, mediaUrl: row.media_url, mediaType: row.media_type, readAloud: row.read_aloud, shapeType: row.shape_type, shapeColor: row.shape_color, isMagic: row.is_magic, magicRewardCoins: row.magic_reward_coins, magicRewardClaimed: row.magic_reward_claimed, points: row.points_per_question, timeLimit: row.time_limit_seconds, options: row.options.map(({ isCorrect: _hidden, ...option }: Record<string, unknown>) => ({ ...option, text: cleanRichText(String(option.text || "")) })) })) });
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
  res.json({ success: true, questions: result.rows.map((row: Record<string, any>) => ({ id: row.id, text: cleanRichText(String(row.question_text || "")), explanation: row.explanation, mediaUrl: row.media_url, mediaType: row.media_type, readAloud: row.read_aloud, shapeType: row.shape_type, shapeColor: row.shape_color, isMagic: row.is_magic, magicRewardCoins: row.magic_reward_coins, magicRewardClaimed: row.magic_reward_claimed, points: row.points_per_question, timeLimit: row.time_limit_seconds, options: row.options.map(({ isCorrect: _hidden, ...option }: Record<string, unknown>) => ({ ...option, text: cleanRichText(String(option.text || "")) })) })) });
});

export default router;
