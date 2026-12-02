import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import pool from "../config/database_connection";
import { verifyPlayerToken, type AuthenticatedRequest } from "../middlewares/authentication_middleware";
import { recordCoinTransaction } from "../services/coin_service";
import { awardEligibleBadges } from "../services/badge_service";
import { processMagicQuestionAnswer } from "../services/magic_question_service";
import { cleanRichText } from "../helpers/htmlSanitizer";

const router=Router();
const attemptSchema=z.object({attemptId:z.string().uuid(),levelId:z.string().uuid(),questionIds:z.array(z.string().uuid()).max(500).default([]),answers:z.array(z.object({questionId:z.string().uuid(),optionId:z.string().uuid()})).max(500)});
const actionSchema=z.object({actionId:z.string().uuid(),eventKey:z.enum(["question_skipped","wrong_option_removed","answer_revealed"]),levelId:z.string().uuid(),questionId:z.string().uuid()});
const popupAnswerSchema=z.object({campaignId:z.string().uuid(),questionId:z.string().uuid(),optionId:z.string().uuid()});
router.get("/gameplay/popup-question",verifyPlayerToken,async(req:AuthenticatedRequest,res)=>{const r=await pool.query(`SELECT q.id,q.popup_campaign_id,q.question_text,q.explanation,q.media_url,q.media_type,q.shape_type,q.shape_color,q.popup_reward_coins,COALESCE(json_agg(json_build_object('id',o.id,'text',o.option_text,'mediaUrl',o.media_url,'mediaType',o.media_type,'shapeType',o.shape_type,'shapeColor',o.shape_color) ORDER BY o.option_order) FILTER(WHERE o.id IS NOT NULL),'[]') options FROM questions q JOIN users u ON u.id=$1 JOIN users account ON account.id=COALESCE(u.parent_user_id,u.id) LEFT JOIN question_options o ON o.question_id=q.id WHERE q.is_popup=true AND q.popup_active=true AND q.status='published' AND (q.popup_audience='all_users' OR account.created_at>=q.popup_activated_at) AND NOT EXISTS(SELECT 1 FROM popup_question_answers a WHERE a.user_id=u.id AND a.campaign_id=q.popup_campaign_id) GROUP BY q.id ORDER BY q.popup_activated_at ASC LIMIT 1`,[req.user!.id]);res.json({success:true,popupQuestion:r.rows[0]?{id:r.rows[0].id,campaignId:r.rows[0].popup_campaign_id,text:r.rows[0].question_text,explanation:r.rows[0].explanation,mediaUrl:r.rows[0].media_url,mediaType:r.rows[0].media_type,shapeType:r.rows[0].shape_type,shapeColor:r.rows[0].shape_color,rewardCoins:Number(r.rows[0].popup_reward_coins),options:r.rows[0].options}:null});});
router.post("/gameplay/popup-question/answer", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
  const parsed = popupAnswerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid answer." });
  const data = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${req.user!.id}:${data.campaignId}`]);
    const prior = await client.query("SELECT question_id,selected_option_id,is_correct,reward_coins FROM popup_question_answers WHERE user_id=$1 AND campaign_id=$2", [req.user!.id, data.campaignId]);
    if (prior.rowCount) {
      if (prior.rows[0].question_id !== data.questionId || prior.rows[0].selected_option_id !== data.optionId) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "This question has already been answered." });
      }
      const details = await client.query("SELECT q.explanation,o.id,o.option_text,o.media_url,o.media_type,o.shape_type,o.shape_color FROM questions q JOIN question_options o ON o.question_id=q.id WHERE q.id=$1 AND o.is_correct=true", [data.questionId]);
      const balance = await client.query("SELECT coins_count FROM users WHERE id=$1", [req.user!.id]);
      await client.query("COMMIT");
      return res.json({ success: true, isCorrect: prior.rows[0].is_correct, rewardCoins: Number(prior.rows[0].reward_coins), coinBalance: Number(balance.rows[0]?.coins_count || 0), correctAnswer: details.rows[0] ? { id: details.rows[0].id, text: details.rows[0].option_text, mediaUrl: details.rows[0].media_url, mediaType: details.rows[0].media_type, shapeType: details.rows[0].shape_type, shapeColor: details.rows[0].shape_color } : null, explanation: details.rows[0]?.explanation, alreadyAnswered: true });
    }

    const answerOptions = await client.query(`SELECT q.popup_reward_coins,q.popup_max_participants,q.question_text,q.explanation,o.id option_id,o.option_text,o.media_url,o.media_type,o.is_correct,o.shape_type,o.shape_color
      FROM questions q JOIN users u ON u.id=$2 JOIN users account ON account.id=COALESCE(u.parent_user_id,u.id) JOIN question_options o ON o.question_id=q.id
      WHERE q.id=$1 AND q.popup_campaign_id=$3 AND q.is_popup=true AND q.popup_active=true AND q.status='published'
        AND (q.popup_audience='all_users' OR account.created_at>=q.popup_activated_at)
      ORDER BY o.option_order FOR UPDATE OF q`, [data.questionId, req.user!.id, data.campaignId]);
    if (!answerOptions.rowCount || !answerOptions.rows.some((option: any) => option.option_id === data.optionId)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ success: false, message: "This promotional question is no longer available." });
    }

    const participantLimit = answerOptions.rows[0].popup_max_participants === null ? null : Number(answerOptions.rows[0].popup_max_participants);
    if (participantLimit !== null) {
      const count = await client.query("SELECT COUNT(DISTINCT user_id)::int participants FROM popup_question_answers WHERE campaign_id=$1", [data.campaignId]);
      if (Number(count.rows[0]?.participants || 0) >= participantLimit) {
        await client.query("UPDATE questions SET popup_active=false,popup_campaign_id=NULL,popup_activated_at=NULL,updated_at=NOW() WHERE id=$1 AND popup_campaign_id=$2", [data.questionId, data.campaignId]);
        await client.query("COMMIT");
        return res.status(409).json({ success: false, code: "POPUP_CAMPAIGN_FULL", message: "This promotional question has reached its participant limit." });
      }
    }

    const correct = answerOptions.rows.find((option: any) => option.is_correct);
    const selected = answerOptions.rows.find((option: any) => option.option_id === data.optionId);
    const isCorrect = Boolean(selected.is_correct);
    const reward = isCorrect ? Number(answerOptions.rows[0].popup_reward_coins) : 0;
    await client.query("INSERT INTO popup_question_answers(user_id,question_id,campaign_id,selected_option_id,is_correct,reward_coins) VALUES($1,$2,$3,$4,$5,$6)", [req.user!.id, data.questionId, data.campaignId, data.optionId, isCorrect, reward]);

    let balance: number;
    if (reward) {
      const transaction = await recordCoinTransaction({ userId: req.user!.id, type: "reward", amount: reward, description: "Promotional question reward", reference: `popup-question:${data.campaignId}:user:${req.user!.id}`, metadata: { campaignId: data.campaignId, questionId: data.questionId } }, client);
      balance = Number(transaction.balance_after);
    } else {
      const player = await client.query("SELECT coins_count FROM users WHERE id=$1", [req.user!.id]);
      balance = Number(player.rows[0]?.coins_count || 0);
    }

    let campaignCompleted = false;
    if (participantLimit !== null) {
      const count = await client.query("SELECT COUNT(DISTINCT user_id)::int participants FROM popup_question_answers WHERE campaign_id=$1", [data.campaignId]);
      campaignCompleted = Number(count.rows[0]?.participants || 0) >= participantLimit;
      if (campaignCompleted) await client.query("UPDATE questions SET popup_active=false,popup_campaign_id=NULL,popup_activated_at=NULL,updated_at=NOW() WHERE id=$1 AND popup_campaign_id=$2", [data.questionId, data.campaignId]);
    }

    await client.query("COMMIT");
    return res.json({ success: true, isCorrect, rewardCoins: reward, coinBalance: balance, campaignCompleted, correctAnswer: { id: correct.option_id, text: correct.option_text, mediaUrl: correct.media_url, mediaType: correct.media_type, shapeType: correct.shape_type, shapeColor: correct.shape_color }, explanation: answerOptions.rows[0].explanation });
  } catch (error: any) {
    await client.query("ROLLBACK");
    if (error.code === "23505") return res.status(409).json({ success: false, message: "This question has already been answered." });
    throw error;
  } finally {
    client.release();
  }
});
const answerCheckSchema=z.object({levelId:z.string().uuid(),questionId:z.string().uuid(),optionId:z.string().uuid()});
router.use(["/gameplay/refill","/gameplay/attempts"],verifyPlayerToken);
router.use(["/gameplay/actions"],verifyPlayerToken);

router.get("/gameplay/status",verifyPlayerToken,async(req:AuthenticatedRequest,res)=>{const r=await pool.query(`SELECT u.coins_count,u.lives_remaining,s.max_lives,s.passing_score_percent,s.refill_coin_cost FROM users u CROSS JOIN gameplay_settings s WHERE u.id=$1 AND s.id=1`,[req.user!.id]);if(!r.rows[0])return res.status(404).json({success:false,message:"Player not found."});res.json({success:true,...r.rows[0]});});

router.get("/gameplay/categories/:categoryId/levels",verifyPlayerToken,async(req:AuthenticatedRequest,res)=>{if(!z.string().uuid().safeParse(req.params.categoryId).success)return res.status(400).json({success:false,message:"Invalid category."});const r=await pool.query(`SELECT l.id,l.name,l.level_number,l.description,l.image_url,l.points_per_question,l.time_limit_seconds,COALESCE(MAX(a.score_percent),0)::int best_score,COALESCE(BOOL_OR(a.passed),false) completed FROM game_levels l LEFT JOIN gameplay_attempts a ON a.level_id=l.id AND a.user_id=$1 WHERE l.category_id=$2 GROUP BY l.id ORDER BY l.level_number`,[req.user!.id,req.params.categoryId]);const rows=r.rows as Array<Record<string,any>>;const levels=rows.map((level:Record<string,any>,index:number,all:Array<Record<string,any>>)=>({...level,unlocked:index===0||Boolean(all[index-1]?.completed)}));res.json({success:true,levels});});

router.get("/gameplay/learning-topics/:topicId/levels",verifyPlayerToken,async(req:AuthenticatedRequest,res)=>{if(!z.string().uuid().safeParse(req.params.topicId).success)return res.status(400).json({success:false,message:"Invalid topic."});const r=await pool.query(`SELECT l.id,l.title,l.sort_order,l.description,l.image_url,l.points_per_question,l.time_limit_seconds,l.questions_per_play,COALESCE(MAX(a.score_percent),0)::int best_score,COALESCE(BOOL_OR(a.passed),false) completed FROM learning_items l LEFT JOIN gameplay_attempts a ON a.learning_level_id=l.id AND a.user_id=$1 WHERE l.parent_id=$2 AND l.item_type='level' GROUP BY l.id ORDER BY l.sort_order,l.created_at`,[req.user!.id,req.params.topicId]);const rows=r.rows as Array<Record<string,any>>;const levels=rows.map((level:Record<string,any>,index:number,all:Array<Record<string,any>>)=>({...level,level_number:level.sort_order||index+1,unlocked:index===0||Boolean(all[index-1]?.completed)}));res.json({success:true,levels});});

router.post("/gameplay/check-answer",verifyPlayerToken,async(req:AuthenticatedRequest,res)=>{
  const parsed=answerCheckSchema.safeParse(req.body);
  if(!parsed.success)return res.status(400).json({success:false,errors:parsed.error.issues});
  const d=parsed.data, client=await pool.connect();
  try {
    await client.query("BEGIN");
    const player=await client.query("SELECT lives_remaining FROM users WHERE id=$1 FOR UPDATE",[req.user!.id]);
    if(!player.rows[0]){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"Player not found."});}
    if(Number(player.rows[0].lives_remaining)<=0){await client.query("ROLLBACK");return res.status(409).json({success:false,code:"NO_LIVES",message:"You have no lives remaining. Restore your lives before answering."});}
    const r=await client.query(`SELECT o.is_correct,q.explanation,q.is_magic,q.magic_reward_coins FROM questions q JOIN question_options o ON o.question_id=q.id WHERE q.id=$1 AND (q.level_id=$2 OR q.learning_level_id=$2) AND q.status='published' AND o.id=$3`,[d.questionId,d.levelId,d.optionId]);
    if(!r.rows[0]){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"That answer option is not available for this question."});}
    const row=r.rows[0], isCorrect=Boolean(row.is_correct);
    const magicReward = row.is_magic ? await processMagicQuestionAnswer({ client, userId:req.user!.id, questionId:d.questionId, levelId:d.levelId, optionId:d.optionId, isCorrect, rewardCoins:Number(row.magic_reward_coins) }) : { magicRewardCoins:0, magicRewarded:false };
    const balance=await client.query("SELECT coins_count FROM users WHERE id=$1",[req.user!.id]);
    await client.query("COMMIT");
    res.json({success:true,isCorrect,explanation:row.explanation||"",...magicReward,coinBalance:Number(balance.rows[0].coins_count)});
  } catch(error){await client.query("ROLLBACK");throw error;} finally {client.release();}
});

router.get("/gameplay/actions",async(_req,res)=>{const keys=["question_skipped","wrong_option_removed","answer_revealed"];const r=await pool.query("SELECT name,event_key,amount,description,is_active FROM coin_rules WHERE type='deduction' AND event_key=ANY($1) ORDER BY name",[keys]);res.json({success:true,actions:r.rows});});

router.post("/gameplay/actions",async(req:AuthenticatedRequest,res)=>{const parsed=actionSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({success:false,errors:parsed.error.issues});const d=parsed.data;const client=await pool.connect();try{await client.query("BEGIN");const actionKey=`${req.user!.id}:${d.levelId}:${d.questionId}:${d.eventKey}`;await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[actionKey]);const processed=await client.query("SELECT 1 FROM coin_transactions WHERE user_id=$1 AND metadata->>'levelId'=$2 AND metadata->>'questionId'=$3 AND metadata->>'eventKey'=$4 AND reference LIKE 'game-action:%' LIMIT 1",[req.user!.id,d.levelId,d.questionId,d.eventKey]);if(processed.rowCount){await client.query("ROLLBACK");return res.status(409).json({success:false,message:"This action was already processed."});}const question=await client.query("SELECT is_magic FROM questions WHERE id=$1 AND (level_id=$2 OR learning_level_id=$2) AND status='published'",[d.questionId,d.levelId]);if(!question.rowCount){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"Question not found in this level."});}if(question.rows[0].is_magic){await client.query("ROLLBACK");return res.status(409).json({success:false,code:"MAGIC_QUESTION_NO_HELP",message:"Help options cannot be used on a Magic Question."});}const ruleResult=await client.query("SELECT * FROM coin_rules WHERE event_key=$1 AND type='deduction' AND is_active=true",[d.eventKey]);const rule=ruleResult.rows[0];if(!rule){await client.query("ROLLBACK");return res.status(409).json({success:false,code:"RULE_INACTIVE",message:"This help option is not currently available."});}const options=await client.query(`SELECT o.id,o.is_correct FROM questions q JOIN question_options o ON o.question_id=q.id WHERE q.id=$1 AND (q.level_id=$2 OR q.learning_level_id=$2) AND q.status='published' ORDER BY o.option_order`,[d.questionId,d.levelId]);const tx=await recordCoinTransaction({userId:req.user!.id,type:"deduction",amount:Number(rule.amount),description:rule.description||rule.name,reference:`game-action:${d.actionId}`,ruleId:rule.id,metadata:{eventKey:d.eventKey,levelId:d.levelId,questionId:d.questionId}},client);let effect:Record<string,unknown>={};if(d.eventKey==="answer_revealed")effect={correctOptionId:options.rows.find((o:{is_correct:boolean})=>o.is_correct)?.id};if(d.eventKey==="wrong_option_removed"){const wrong=options.rows.filter((o:{is_correct:boolean})=>!o.is_correct);effect={removedOptionId:wrong[Math.floor(Math.random()*wrong.length)]?.id};}await client.query("COMMIT");res.status(201).json({success:true,eventKey:d.eventKey,amountDeducted:Number(rule.amount),coinBalance:Number(tx.balance_after),...effect});}catch(error:any){await client.query("ROLLBACK");if(error.code==="23505")return res.status(409).json({success:false,message:"This action was already processed."});if(error.status)return res.status(error.status).json({success:false,message:error.message});throw error;}finally{client.release();}});

router.post("/gameplay/refill",async(req:AuthenticatedRequest,res)=>{const client=await pool.connect();try{await client.query("BEGIN");const r=await client.query(`SELECT u.coins_count,u.lives_remaining,s.max_lives,s.refill_coin_cost FROM users u CROSS JOIN gameplay_settings s WHERE u.id=$1 AND s.id=1 FOR UPDATE OF u`,[req.user!.id]);const state=r.rows[0];if(!state){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"Player not found."});}if(Number(state.lives_remaining)>0){await client.query("COMMIT");return res.json({success:true,refilled:false,livesRemaining:Number(state.lives_remaining),maxLives:Number(state.max_lives),coinBalance:Number(state.coins_count)});}if(Number(state.coins_count)<Number(state.refill_coin_cost)){await client.query("ROLLBACK");return res.status(409).json({success:false,code:"INSUFFICIENT_COINS",message:"You need more coins to restore your lives.",refillCoinCost:Number(state.refill_coin_cost),coinBalance:Number(state.coins_count)});}const tx=await recordCoinTransaction({userId:req.user!.id,type:"deduction",amount:Number(state.refill_coin_cost),description:`Refilled all ${state.max_lives} lives`,reference:`life-refill:manual:${randomUUID()}`},client);await client.query("UPDATE users SET lives_remaining=$1,updated_at=NOW() WHERE id=$2",[state.max_lives,req.user!.id]);await client.query("COMMIT");res.json({success:true,refilled:true,livesRemaining:Number(state.max_lives),maxLives:Number(state.max_lives),coinBalance:Number(tx.balance_after),refillCoinCost:Number(state.refill_coin_cost)});}catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}});

router.post("/gameplay/attempts",async(req:AuthenticatedRequest,res)=>{const parsed=attemptSchema.safeParse(req.body);if(!parsed.success)return res.status(400).json({success:false,errors:parsed.error.issues});const d=parsed.data;const client=await pool.connect();try{await client.query("BEGIN");const duplicate=await client.query("SELECT result FROM gameplay_attempts WHERE id=$1 AND user_id=$2",[d.attemptId,req.user!.id]);if(duplicate.rows[0]){await client.query("COMMIT");return res.json({success:true,...duplicate.rows[0].result,replayed:true});}
 const playedQuestionIds=d.questionIds.length?d.questionIds:d.answers.map(answer=>answer.questionId);
 const settingsResult=await client.query("SELECT * FROM gameplay_settings WHERE id=1");const userResult=await client.query("SELECT coins_count,lives_remaining,total_xp FROM users WHERE id=$1 FOR UPDATE",[req.user!.id]);const questionResult=await client.query(`SELECT q.id question_id,o.id option_id FROM questions q JOIN question_options o ON o.question_id=q.id AND o.is_correct=true WHERE (q.level_id=$1 OR q.learning_level_id=$1) AND q.id=ANY($2::uuid[]) AND q.status='published' ORDER BY q.id`,[d.levelId,playedQuestionIds]);const levelResult=await client.query("SELECT id,points_per_question,'game' kind FROM game_levels WHERE id=$1 UNION ALL SELECT id,points_per_question,'learn' kind FROM learning_items WHERE id=$1 AND item_type='level' LIMIT 1",[d.levelId]);const bestResult=await client.query("SELECT COALESCE(MAX(correct_answers),0)::int best FROM gameplay_attempts WHERE user_id=$1 AND (level_id=$2 OR learning_level_id=$2)",[req.user!.id,d.levelId]);const settings=settingsResult.rows[0],user=userResult.rows[0],questions=questionResult.rows,level=levelResult.rows[0];if(!user){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"Player not found."});}if(!questions.length||!level){await client.query("ROLLBACK");return res.status(409).json({success:false,message:"This level has no playable questions."});}if(Number(user.lives_remaining)<=0){await client.query("ROLLBACK");return res.status(409).json({success:false,code:"NO_LIVES",message:"You need more coins to restore your lives.",livesRemaining:0,coinBalance:Number(user.coins_count),refillCoinCost:Number(settings.refill_coin_cost)});}
 const answerMap=new Map(d.answers.map(a=>[a.questionId,a.optionId]));const correct=questions.reduce((n:number,q:{question_id:string;option_id:string})=>n+(answerMap.get(q.question_id)===q.option_id?1:0),0);const total=questions.length;const score=Math.round(correct*100/total);const passed=score>=Number(settings.passing_score_percent);let lives=Number(user.lives_remaining),balance=Number(user.coins_count),refilled=false,needsPurchase=false,refillTransactionId=null;if(!passed){lives=Math.max(0,lives-1);if(lives===0){const cost=Number(settings.refill_coin_cost);if(balance>=cost){const tx=await recordCoinTransaction({userId:req.user!.id,type:"deduction",amount:cost,description:`Automatic refill to ${settings.max_lives} lives after a failed level`,reference:`life-refill:${d.attemptId}`,metadata:{levelId:d.levelId,attemptId:d.attemptId}},client);refillTransactionId=tx.id;balance=Number(tx.balance_after);lives=Number(settings.max_lives);refilled=true;}else needsPurchase=true;}await client.query("UPDATE users SET lives_remaining=$1,updated_at=NOW() WHERE id=$2",[lives,req.user!.id]);}
 const xpEarned=Math.max(0,correct-Number(bestResult.rows[0].best))*Number(level.points_per_question);const totalXp=Number(user.total_xp)+xpEarned;if(xpEarned>0)await client.query("UPDATE users SET total_xp=$1,updated_at=NOW() WHERE id=$2",[totalXp,req.user!.id]);const result={attemptId:d.attemptId,scorePercent:score,correctAnswers:correct,totalQuestions:total,passed,passingScorePercent:Number(settings.passing_score_percent),lifeLost:!passed,livesRemaining:lives,maxLives:Number(settings.max_lives),coinBalance:balance,refilled,refillCoinCost:Number(settings.refill_coin_cost),needsPurchase,xpEarned,totalXp};await client.query(`INSERT INTO gameplay_attempts(id,user_id,level_id,learning_level_id,score_percent,correct_answers,total_questions,passed,life_lost,lives_after,refill_transaction_id,xp_awarded,result) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[d.attemptId,req.user!.id,level.kind==="game"?d.levelId:null,level.kind==="learn"?d.levelId:null,score,correct,total,passed,!passed,lives,refillTransactionId,xpEarned,result]);const awardedBadges=await awardEligibleBadges(req.user!.id,client);const accountId=req.user!.accountId||req.user!.id;let referralReward:number|null=null;const referral=await client.query(`SELECT r.id,r.referrer_id,s.is_enabled,s.reward_coins FROM referrals r CROSS JOIN referral_settings s WHERE r.referred_user_id=$1 AND r.status='pending' AND s.id=1 FOR UPDATE OF r`,[accountId]);if(referral.rows[0]?.is_enabled){const pending=referral.rows[0];const tx=await recordCoinTransaction({userId:pending.referrer_id,type:"reward",amount:Number(pending.reward_coins),description:"Referral reward for a friend completing their first game",reference:`referral:${pending.id}`,metadata:{referralId:pending.id,referredUserId:accountId}},client);await client.query("UPDATE referrals SET status='qualified',reward_coins=$1,coin_transaction_id=$2,qualified_at=NOW() WHERE id=$3",[pending.reward_coins,tx.id,pending.id]);referralReward=Number(pending.reward_coins);}const finalResult={...result,awardedBadges,referralReward:referralReward===null?null:{coins:referralReward}};await client.query("UPDATE gameplay_attempts SET result=$1 WHERE id=$2",[finalResult,d.attemptId]);await client.query("COMMIT");res.status(201).json({success:true,...finalResult});}catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}});

router.post("/gameplay/review", verifyPlayerToken, async (req: AuthenticatedRequest, res) => {
	const parsed = z.object({ levelId: z.string().uuid(), questionIds: z.array(z.string().uuid()).max(500).default([]), answers: z.array(z.object({ questionId: z.string().uuid(), optionId: z.string().uuid() })).max(500) }).safeParse(req.body);
	if (!parsed.success) return res.status(400).json({ success: false, errors: parsed.error.issues });
	const answerMap = new Map(parsed.data.answers.map((answer) => [answer.questionId, answer.optionId]));
	const result = await pool.query(`SELECT q.id question_id,q.question_text,q.explanation,o.id correct_option_id
		FROM questions q JOIN question_options o ON o.question_id=q.id AND o.is_correct=true
		WHERE (q.level_id=$1 OR q.learning_level_id=$1) AND (cardinality($2::uuid[])=0 OR q.id=ANY($2::uuid[])) AND q.status='published' ORDER BY q.id`, [parsed.data.levelId,parsed.data.questionIds]);
	return res.json({ success: true, breakdown: result.rows.map((question: Record<string, any>) => ({
		questionId: question.question_id, questionText: cleanRichText(String(question.question_text || "")), explanation: question.explanation || "",
		correctOptionId: question.correct_option_id, selectedOptionId: answerMap.get(question.question_id) || null,
		isCorrect: answerMap.get(question.question_id) === question.correct_option_id,
	})) });
});

export default router;
