FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
# Les données SQLite vont dans /data (monter un volume persistant ici)
ENV DB_FILE=/data/recouvrement.db
EXPOSE 3000
CMD ["node", "--no-warnings=ExperimentalWarning", "src/index.js"]
