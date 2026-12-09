import { z } from "zod";

export const notificationIdParamSchema = z.object({
  id: z.string().uuid("id must be a valid id"),
});
