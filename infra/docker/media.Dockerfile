# Module média (ADR-089) : lit les fichiers audio et vidéo reçus par messagerie.
#   docker build -f infra/docker/media.Dockerfile -t company-os-media .
# Contient ffmpeg, libheif (photos HEIC d'iPhone) et whisper.cpp (reconnaissance vocale locale).
# Ne contient AUCUN secret ; au lancement : sans Internet, système de fichiers en lecture seule.
# Debian « testing » : la seule Debian qui fournit whisper.cpp tout prêt (paquet whisper.cpp-tools),
# donc ni compilation ni binaire tiers. Si ce paquet venait à manquer, l'image se construit quand
# même : images des vidéos et conversion d'images restent disponibles, sans la transcription.
FROM debian:forky-slim
# Node officiel (le même que les autres images) : il lance directement le fichier TypeScript du
# service, ce que le Node empaqueté par Debian ne sait pas faire.
COPY --from=node:22.22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg libstdc++6 \
      libheif-examples libheif-plugin-libde265 libheif-plugin-dav1d \
 && (apt-get install -y --no-install-recommends whisper.cpp-tools \
      || echo "ATTENTION : reconnaissance vocale non installée (paquet whisper.cpp-tools absent)") \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY apps/media/package.json ./
COPY apps/media/src/server.ts src/server.ts
ENV NODE_ENV=production PORT=4200 MEDIA_MODEL_DIR=/models
USER 1000:1000
EXPOSE 4200
HEALTHCHECK --interval=20s --timeout=4s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4200/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.ts"]
