# Терминальный мост WS↔SSH (v1.10.0): один процесс Node, порту 8080
# внутри docker-сети. Наружу не публикуется — браузер ходит через
# web-nginx location /term-ws.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
EXPOSE 8080
CMD ["node", "server.js"]
