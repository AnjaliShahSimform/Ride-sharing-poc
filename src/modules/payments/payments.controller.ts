import type { Request, Response } from "express";
import * as paymentsService from "./payments.service";
import type { FeeQuery, VerifyPaymentInput } from "./payments.schemas";

export async function feeHandler(req: Request, res: Response) {
  const { vehicleId } = req.query as unknown as FeeQuery;
  res.status(200).json(await paymentsService.quoteFee(req.user!.sub, vehicleId));
}

export async function createPaymentHandler(req: Request, res: Response) {
  res.status(201).json(await paymentsService.createPayment(req.user!.sub, req.body));
}

export async function getPaymentHandler(req: Request, res: Response) {
  res.status(200).json(await paymentsService.getPayment(req.user!.sub, req.params.id));
}

export async function verifyPaymentHandler(req: Request, res: Response) {
  res.status(200).json(await paymentsService.verifyPayment(req.user!.sub, req.params.id, req.body as VerifyPaymentInput));
}

export async function devPayHandler(req: Request, res: Response) {
  res.status(200).json(await paymentsService.devPay(req.user!.sub, req.params.id));
}
