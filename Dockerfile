FROM node:22-alpine

WORKDIR /app

COPY package.json server.json catalog.json glama.json LICENSE README.md ./
COPY src ./src

USER node

ENV DEEDSPREAD_MCP_URL=https://deedspread.com/api/mcp

ENTRYPOINT ["node", "/app/src/index.mjs"]
