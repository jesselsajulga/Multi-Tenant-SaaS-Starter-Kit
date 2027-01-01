# postgres:15-alpine plus pgvector. Keep the Alpine base: the official pgvector image is Debian, which
# sorts text differently, so the existing volume's text indexes would be wrong under it.
FROM postgres:15-alpine AS build
RUN apk add --no-cache build-base
ADD --checksum=sha256:4c51677b5620bce4544f06b34e354805ce05662be58927ae6119ce54c4d15952 \
    https://github.com/pgvector/pgvector/archive/refs/tags/v1.0.0.tar.gz /tmp/pgvector.tar.gz
# OPTFLAGS="" builds for any processor, not only this one. DESTDIR collects just pgvector's files.
RUN mkdir /tmp/pgvector \
    && tar -xzf /tmp/pgvector.tar.gz -C /tmp/pgvector --strip-components=1 \
    && make -C /tmp/pgvector OPTFLAGS="" with_llvm=no \
    && make -C /tmp/pgvector install DESTDIR=/out with_llvm=no

FROM postgres:15-alpine
COPY --from=build /out/ /
