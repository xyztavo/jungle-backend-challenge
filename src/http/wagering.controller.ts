import { Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { InvalidIdError } from "../application/application-error";
import { wagerRequestSchema } from "../application/requests";
import { type WagerResult, WageringService } from "../application/wagering.service";
import { WalletQueryService } from "../infrastructure/database/wallet-query.service";
import { AuthGuard, type AuthenticatedRequest, assertProvider } from "./auth.guard";
import { correlationIdOf } from "./correlation-id";
import { statusForWagerResult } from "./http-mapping";

@Controller()
@UseGuards(AuthGuard)
export class WageringController {
  constructor(
    private readonly wagering: WageringService,
    private readonly queries: WalletQueryService,
  ) {}

  @Post("wagering/transactions")
  async submit(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WagerResult> {
    const input = wagerRequestSchema.parse(body);
    assertProvider(request, input.providerId);

    const result = await this.wagering.submit(input, idempotencyKey, correlationIdOf(request));
    response.status(statusForWagerResult(result));
    return result;
  }

  @Get("wagering/transactions/:transactionId")
  getTransaction(
    @Param("transactionId", new ParseUUIDPipe({ exceptionFactory: () => new InvalidIdError("transactionId") })) transactionId: string,
  ) {
    return this.queries.getTransaction(transactionId);
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  getProviderTransaction(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
    @Req() request: AuthenticatedRequest,
  ) {
    assertProvider(request, providerId);
    return this.queries.getProviderTransaction(providerId, externalTransactionId);
  }
}
