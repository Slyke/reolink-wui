import { z } from 'zod';

export const communicationChange = z.discriminatedUnion('mode',[
  z.strictObject({mode:z.literal('enabled')}),
  z.strictObject({mode:z.literal('timed'),seconds:z.number().int().min(1).max(31_536_000)}),
  z.strictObject({mode:z.literal('untilRestart')})
]);
export const communicationState = z.object({
  disabled:z.boolean(),disabledUntil:z.iso.datetime({offset:true}).nullable()
});
export type Communication = z.infer<typeof communicationState>;
