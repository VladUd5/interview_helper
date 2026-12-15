import { z } from 'zod';

const uuid = z.string().uuid();
const nonblank = (max: number) => z.string().min(1).max(max)
  .refine(text => text.trim().length > 0 && !/\p{Surrogate}/u.test(text) && !text.includes('\0'));
const stage = z.enum(['recruiter', 'behavioral', 'technical', 'system_design']);
const interaction = z.strictObject({ question: nonblank(2_000), answer: nonblank(6_000) });
export const practiceClaim = z.strictObject({
  job: z.strictObject({
    jobId: uuid,
    token: uuid,
    permitUntil: z.iso.datetime(),
    kind: z.enum(['question', 'feedback']),
    testOnly: z.boolean(),
    input: z.strictObject({
      goal: z.strictObject({
        title: nonblank(200),
        company: z.string().max(200),
        role: z.string().max(200),
        jobDescription: z.string().max(20_000),
        language: z.enum(['ru', 'en']),
        stage,
        focusTopics: z.array(nonblank(240)).max(3),
      }),
      questionCount: z.number().int().min(3).max(10),
      ordinal: z.number().int().min(1).max(10),
      current: interaction.nullable(),
      prior: z.array(interaction).max(2),
      evidence: z.array(nonblank(1_500)).max(8),
    }),
  }).refine(job => job.input.ordinal <= job.input.questionCount
    && (job.kind === 'feedback') === (job.input.current !== null)).nullable(),
});
export type ClaimedPracticeJob = NonNullable<z.output<typeof practiceClaim>['job']>;

export const practiceIdentity = z.strictObject({
  workerId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  modelKey: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  provider: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  modelName: nonblank(200),
});
const rubricEntry = z.strictObject({ score: z.number().int().min(0).max(5).nullable(), reason: nonblank(350) });
export const practiceOutput = z.strictObject({
  feedback: z.strictObject({
    rubric: z.strictObject({ relevance: rubricEntry, structure: rubricEntry, specificity: rubricEntry, accuracy: rubricEntry }),
    quote: nonblank(250),
    grounding: z.strictObject({ index: z.number().int().min(0).max(7), quote: nonblank(250) }).nullable(),
    improvements: z.array(nonblank(350)).min(1).max(3),
    exampleStructure: nonblank(1_000),
    followUp: nonblank(500),
  }).nullable(),
  nextQuestion: z.strictObject({ question: nonblank(1_200), topic: nonblank(120) }).nullable(),
});
export type PracticeIdentity = z.output<typeof practiceIdentity>;
export type PracticeOutput = z.output<typeof practiceOutput>;
export type PracticeLease = Pick<ClaimedPracticeJob, 'jobId' | 'token'>;
export type PracticeFinish = PracticeLease & ({ outcome: 'completed'; output: PracticeOutput }
  | { outcome: 'failed'; error: 'provider_unavailable' | 'invalid_feedback' });
