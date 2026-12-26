import { z } from 'zod/v3'

export const scheduledTaskFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Name is required')
      .max(100, 'Name must be 100 characters or less'),
    query: z.string().trim().min(1, 'Prompt is required'),
    scheduleType: z.enum(['daily', 'hourly', 'minutes']),
    scheduleTime: z.string().optional(),
    scheduleInterval: z.number().int().min(1).max(60).optional(),
    providerId: z.string().optional(),
    enabled: z.boolean(),
    // Matches the server bound in routes/scheduled-jobs.ts.
    maxRetries: z
      .number({ invalid_type_error: 'Enter a number' })
      .int()
      .min(0, 'Cannot be negative')
      .max(10, 'At most 10 retries'),
    notifyOnFailure: z.boolean(),
  })
  .superRefine((data, ctx) => {
    if (data.scheduleType === 'daily' && !data.scheduleTime) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Time is required for daily schedule',
        path: ['scheduleTime'],
      })
    }
    if (
      (data.scheduleType === 'hourly' || data.scheduleType === 'minutes') &&
      (!data.scheduleInterval || data.scheduleInterval < 1)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Interval must be at least 1',
        path: ['scheduleInterval'],
      })
    }
  })

export type ScheduledTaskFormValues = z.infer<typeof scheduledTaskFormSchema>
