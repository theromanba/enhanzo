FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY src ./src
COPY public ./public
RUN if [ ! -f /app/public/sample.jpg ]; then ffmpeg -y -v error -f lavfi -i "testsrc2=size=640x400:rate=1:duration=1" -frames:v 1 -vf "boxblur=2:1,noise=alls=12:allf=t" -q:v 12 /app/public/sample.jpg; fi
RUN mkdir -p /app/tmp && chown -R node:node /app
USER node
ENV PORT=4173 HOST=0.0.0.0 TMP_DIR=/app/tmp
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4173)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
