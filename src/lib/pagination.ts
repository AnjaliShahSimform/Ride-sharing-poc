import { z } from "zod";

// Paging for a user's own lists ("my rides", "my bookings"). Admin lists keep
// their own, larger limits in admin.schemas.ts. Values arrive as query strings.
export const pageQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(50).default(20),
});

export type PageQuery = z.infer<typeof pageQuerySchema>;

// The envelope every paginated list returns.
export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export function pageArgs({ page, pageSize }: PageQuery): { skip: number; take: number } {
  return { skip: (page - 1) * pageSize, take: pageSize };
}
