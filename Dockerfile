FROM node:20-alpine
WORKDIR /app
COPY server.js ./
COPY public ./public
ENV PORT=10000 DATA_DIR=/data TRUST_PROXY=1
VOLUME /data
EXPOSE 10000
CMD ["node", "server.js"]
