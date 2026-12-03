FROM oven/bun:1

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run typecheck

EXPOSE 3000
STOPSIGNAL SIGTERM
CMD ["sh", "-c", "bun run db:migrate && exec bun src/main.ts"]
