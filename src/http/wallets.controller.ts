import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import { InvalidIdError, InvalidLimitError } from "../application/application-error";
import { createWalletRequestSchema } from "../application/requests";
import { WageringService } from "../application/wagering.service";
import { WalletQueryService } from "../infrastructure/database/wallet-query.service";
import { AuthGuard, type AuthenticatedRequest } from "./auth.guard";
import { correlationIdOf } from "./correlation-id";

const walletIdPipe = new ParseUUIDPipe({ exceptionFactory: () => new InvalidIdError("walletId") });

@Controller("wallets")
@UseGuards(AuthGuard)
export class WalletsController {
  constructor(
    private readonly wagering: WageringService,
    private readonly queries: WalletQueryService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  createWallet(@Body() body: unknown, @Req() request: AuthenticatedRequest) {
    const input = createWalletRequestSchema.parse(body);
    return this.wagering.createWallet(input, correlationIdOf(request));
  }

  @Get(":walletId")
  getWallet(@Param("walletId", walletIdPipe) walletId: string) {
    return this.queries.getWallet(walletId);
  }

  @Get(":walletId/ledger")
  getLedger(
    @Param("walletId", walletIdPipe) walletId: string,
    @Query("cursor") cursor?: string,
    @Query("limit") limit = "50",
  ) {
    const pageSize = Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1) throw new InvalidLimitError();
    return this.queries.getLedger(walletId, cursor, pageSize);
  }

  @Post(":walletId/reconciliation")
  @HttpCode(HttpStatus.OK)
  reconcile(@Param("walletId", walletIdPipe) walletId: string) {
    return this.queries.reconcile(walletId);
  }
}
