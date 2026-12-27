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
    scheduleInterval: z.number().optional(),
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
    if (data.scheduleType === 'hourly' || data.scheduleType === 'minutes') {
      const interval = data.scheduleInterval
      let message: string | undefined
      if (interval === undefined || interval < 1) {
        message = 'Interval must be at least 1'
      } else if (!Number.isInteger(interval)) {
        message = 'Interval must be a whole number'
      } else if (interval > 60) {
        message = 'Interval must be 60 or less'
      }
      if (message) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message,
          path: ['scheduleInterval'],
        })
      }
    }
  })

export type ScheduledTaskFormValues = z.infer<typeof scheduledTaskFormSchema>
