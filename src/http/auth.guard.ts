import { type CanActivate, type ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { ProviderIdentityMismatchError } from "../application/application-error";

export interface AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>;
  auth?: { subject: string; providerId?: string };
}

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly issuer = process.env.OIDC_ISSUER ?? "http://localhost:8080/realms/jungle";
  private readonly audience = process.env.OIDC_AUDIENCE ?? "jungle-api";
  private readonly jwks = createRemoteJWKSet(
    new URL(process.env.OIDC_JWKS_URI ?? "http://localhost:8080/realms/jungle/protocol/openid-connect/certs"),
  );

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    const token = (Array.isArray(header) ? header[0] : header)?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) throw new UnauthorizedException("Bearer access token is required");

    try {
      const { payload } = await jwtVerify(token, this.jwks, { issuer: this.issuer, audience: this.audience });
      if (!payload.sub) throw new Error("missing subject");
      request.auth = {
        subject: payload.sub,
        providerId: typeof payload.provider_id === "string" ? payload.provider_id : undefined,
      };
      return true;
    } catch {
      throw new UnauthorizedException("Access token is invalid or expired");
    }
  }
}

export function assertProvider(request: AuthenticatedRequest, providerId: string): void {
  if (request.auth?.providerId !== providerId) {
    throw new ProviderIdentityMismatchError();
  }
}
