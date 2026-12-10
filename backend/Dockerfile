FROM node:22.23.3-alpine

LABEL maintainer="cloistr" \
      version="1.0.0" \
      description="Cloistr Tasks Backend API"

WORKDIR /app

# Install dependencies first (better caching)
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application code
COPY . .

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

USER nodejs

EXPOSE 3000

CMD ["node", "server.js"]
