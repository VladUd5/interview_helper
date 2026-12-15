import { z } from 'zod';

const safeText = (max: number) => z.string().max(max)
  .refine(value => !value.includes('\0') && !/\p{Surrogate}/u.test(value));
export const requiredPracticeText = (max: number) => safeText(max).refine(value => value.trim().length > 0);
export const practiceUuid = z.string().uuid().transform(value => value.toLowerCase());
export const practiceStages = ['recruiter', 'behavioral', 'technical', 'system_design'] as const;
export const practiceStage = z.enum(practiceStages);
export type PracticeStage = z.infer<typeof practiceStage>;
const goalBody = z.strictObject({
  title: requiredPracticeText(200).transform(value => value.trim()),
  company: safeText(200).transform(value => value.trim()),
  role: safeText(200).transform(value => value.trim()),
  jobDescription: safeText(20_000),
  language: z.enum(['ru', 'en']),
  stage: practiceStage,
  contextId: practiceUuid.nullable(),
  scheduledAt: z.iso.datetime({ offset: true }).refine(value => {
    const date = new Date(value);
    return Number.isFinite(+date) && date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;
  }).nullable(),
});
export const createGoalBody = goalBody.partial().required({ title: true, stage: true });
export const updateGoalBody = goalBody.partial().refine(value => Object.keys(value).length > 0);
export const practiceStartBody = z.strictObject({
  goalId: practiceUuid,
  stage: practiceStage,
  questionCount: z.number().int().min(3).max(10),
  requestId: practiceUuid,
  reviewMeetingId: practiceUuid.optional(),
  focusTopic: requiredPracticeText(200).transform(value => value.trim()).optional(),
});
export const practiceAnswerBody = z.strictObject({
  turnId: practiceUuid,
  answer: requiredPracticeText(6_000),
  requestId: practiceUuid,
  version: z.number().int().min(1).max(2_147_483_647),
});
export type CreateGoal = z.output<typeof createGoalBody>;
export type UpdateGoal = z.output<typeof updateGoalBody>;
export type PracticeStart = z.output<typeof practiceStartBody>;
export type PracticeAnswer = z.output<typeof practiceAnswerBody>;

export const practiceQuestion = z.strictObject({
  question: requiredPracticeText(1_200),
  topic: requiredPracticeText(120),
});
const rubricEntry = z.strictObject({
  score: z.number().int().min(0).max(5).nullable(),
  reason: requiredPracticeText(350),
});
const reference = z.strictObject({
  index: z.number().int().min(0).max(7),
  quote: requiredPracticeText(250),
});
export const practiceFeedback = z.strictObject({
  rubric: z.strictObject({
    relevance: rubricEntry,
    structure: rubricEntry,
    specificity: rubricEntry,
    accuracy: rubricEntry,
  }),
  quote: requiredPracticeText(250),
  grounding: reference.nullable(),
  improvements: z.array(requiredPracticeText(350)).min(1).max(3),
  exampleStructure: requiredPracticeText(1_000),
  followUp: requiredPracticeText(500),
});
export const practiceResult = z.strictObject({
  feedback: practiceFeedback.nullable(),
  nextQuestion: practiceQuestion.nullable(),
});
export const workerIdentity = z.strictObject({
  workerId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  modelKey: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  provider: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  modelName: requiredPracticeText(200),
});
export const practiceLease = z.strictObject({ jobId: practiceUuid, token: practiceUuid });
export const practiceFinishBody = z.discriminatedUnion('outcome', [
  practiceLease.extend({ outcome: z.literal('completed'), output: z.unknown() }),
  practiceLease.extend({ outcome: z.literal('failed'), error: z.enum(['provider_unavailable', 'invalid_feedback']) }),
]);
export type PracticeWorkerIdentity = z.output<typeof workerIdentity>;
export type PracticeLease = z.output<typeof practiceLease>;
export type PracticeFinish = z.output<typeof practiceFinishBody>;
