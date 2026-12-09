import type { NextFunction, Request, Response } from "express";
import type { ZodSchema } from "zod";

// A synchronous throw inside ordinary (non-async) middleware IS caught
// automatically by Express and routed to the error handler — no asyncHandler
// wrapper needed here. That wrapper only exists for async/await, because a
// rejected promise is not the same thing as a synchronous throw.
export const validateBody = (schema: ZodSchema) => (req: Request, _res: Response, next: NextFunction) => {
  req.body = schema.parse(req.body);
  next();
};

// Query string values arrive as strings (or arrays of strings) — schemas
// passed here must use z.coerce for numbers/dates, same idea as validateBody
// but for req.query instead of req.body.
export const validateQuery = (schema: ZodSchema) => (req: Request, _res: Response, next: NextFunction) => {
  req.query = schema.parse(req.query);
  next();
};

// Same idea for path parameters (req.params): parsed values are not written
// back, since a params schema only validates (e.g. "is this a uuid").
export const validateParams = (schema: ZodSchema) => (req: Request, _res: Response, next: NextFunction) => {
  schema.parse(req.params);
  next();
};
