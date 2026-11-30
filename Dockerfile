FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.mjs ./
COPY public ./public
ENV PORT=8899
ENV HOST=0.0.0.0
EXPOSE 8899
CMD ["node", "server.mjs"]
