FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080

COPY deploy/cloudrun/package.json deploy/cloudrun/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY deploy/cloudrun/server.js deploy/cloudrun/server.js
COPY lib/tts/fish.js lib/tts/fish.js

USER node
EXPOSE 8080
CMD ["node", "deploy/cloudrun/server.js"]
