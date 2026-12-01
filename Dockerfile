# Rozgar Pakistan online server — plain Node, zero dependencies.
# Suga auto-detects Node too; this Dockerfile is explicit control + portability.
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --production
COPY server.js ./
COPY public ./public
RUN mkdir -p data
ENV PORT=3000
ENV DATA_DIR=/app/data
EXPOSE 3000
CMD ["node", "server.js"]
