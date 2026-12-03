import http from "k6/http";
import { check } from "k6";

const BASE_URLS = (__ENV.BASE_URLS || "http://localhost:3000,http://localhost:3001,http://localhost:3002").split(",");
const KEYCLOAK_URL = __ENV.KEYCLOAK_URL || "http://localhost:8080";
const WALLETS = Number(__ENV.WALLETS || 100);
const HOT_WALLET_SHARE = 0.15;
const REPLAY_SHARE = 0.05;
const TOKEN_TTL_MS = 60_000;

http.setResponseCallback(http.expectedStatuses(200, 201, 202, 422));

export const options = {
  scenarios: {
    wagers: {
      executor: "constant-arrival-rate",
      rate: Number(__ENV.RATE || 200),
      timeUnit: "1s",
      duration: __ENV.DURATION || "60s",
      preAllocatedVUs: 50,
      maxVUs: 300,
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    "http_req_duration{wallet:normal}": ["p(99)<1000"],
    "http_req_duration{wallet:hot}": ["p(99)<5000"],
  },
  summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"],
};

function fetchToken() {
  const response = http.post(
    `${KEYCLOAK_URL}/realms/jungle/protocol/openid-connect/token`,
    { grant_type: "password", client_id: "jungle-dev", username: "provider-a", password: "provider-a" },
    { tags: { name: "token" } },
  );
  if (response.status !== 200) throw new Error(`Keycloak answered ${response.status} when asked for a token`);
  return response.json("access_token");
}

function jsonHeaders(token) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

function createWallet(token, amount) {
  const playerId = crypto.randomUUID();
  const response = http.post(
    `${BASE_URLS[0]}/wallets`,
    JSON.stringify({ playerId, initialBalance: { amount, currency: "BRL" } }),
    { headers: jsonHeaders(token), tags: { name: "create-wallet" } },
  );
  if (response.status !== 201) throw new Error(`Wallet creation answered ${response.status}`);
  return { playerId, walletId: response.json("id") };
}

export function setup() {
  const token = fetchToken();
  const wallets = Array.from({ length: WALLETS }, () => createWallet(token, "1000.00"));
  return { wallets, hotWallet: createWallet(token, "1000000.00") };
}

let token;
let tokenFetchedAt = 0;
let lastRequest;

function currentToken() {
  if (!token || Date.now() - tokenFetchedAt > TOKEN_TTL_MS) {
    token = fetchToken();
    tokenFetchedAt = Date.now();
  }
  return token;
}

function randomAmount() {
  const cents = 100 + Math.floor(Math.random() * 900);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

function pick(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function newRequest({ wallets, hotWallet }) {
  const isHot = Math.random() < HOT_WALLET_SHARE;
  const wallet = isHot ? hotWallet : pick(wallets);
  const externalTransactionId = crypto.randomUUID();

  return {
    walletTag: isHot ? "hot" : "normal",
    idempotencyKey: `provider-a:${externalTransactionId}`,
    body: {
      providerId: "provider-a",
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: crypto.randomUUID(),
      gameId: "load-game",
      kind: Math.random() < 0.8 ? "BET" : "WIN",
      money: { amount: randomAmount(), currency: "BRL" },
    },
  };
}

export default function (data) {
  const isReplay = Boolean(lastRequest) && Math.random() < REPLAY_SHARE;
  const request = isReplay ? lastRequest : newRequest(data);
  lastRequest = request;

  const response = http.post(`${pick(BASE_URLS)}/wagering/transactions`, JSON.stringify(request.body), {
    headers: { ...jsonHeaders(currentToken()), "idempotency-key": request.idempotencyKey },
    tags: { name: "submit", wallet: request.walletTag, replay: String(isReplay) },
  });

  check(response, {
    "status is one of 200, 201, 202 or 422": (r) => [200, 201, 202, 422].includes(r.status),
    "a replay returns the original result": (r) => !isReplay || r.json("idempotentReplay") === true,
  });
}
