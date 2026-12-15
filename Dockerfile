FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY cli ./cli
COPY public ./public
COPY skills ./skills
# Données hors image: montez un volume sur /var/lib/mybots
VOLUME ["/var/lib/mybots"]
ENV MYBOTS_HOST=0.0.0.0 MYBOTS_PORT=8787 MYBOTS_DATA_DIR=/var/lib/mybots
EXPOSE 8787
CMD ["node", "server/server.mjs"]
