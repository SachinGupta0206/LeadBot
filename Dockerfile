FROM node:20-slim

WORKDIR /app

# Install dependencies first (cached layer)
COPY package.json package-lock.json ./
RUN npm ci

# Build the TypeScript source
COPY tsconfig.json ./
COPY config.yaml ./
COPY src ./src
RUN npm run build

ENV NODE_ENV=production
# Render injects PORT at runtime
EXPOSE 8000

CMD ["node", "dist/server.js"]
