FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /srv
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY app ./app
COPY scripts ./scripts
COPY docker-entrypoint.sh ./docker-entrypoint.sh
# sed: strip CR in case the file was checked out with Windows line endings despite .gitattributes.
RUN sed -i 's/\r$//' /srv/docker-entrypoint.sh \
    && useradd -r -u 10001 marquee && mkdir /data && chown -R marquee /srv /data && chmod +x /srv/docker-entrypoint.sh
VOLUME /data
USER marquee

EXPOSE 8000
ENTRYPOINT ["/srv/docker-entrypoint.sh"]
# WEB_CONCURRENCY (compose: API_WORKERS) sets the worker count; 1 suits a 1 vCPU / 2 GB VPS.
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --workers ${WEB_CONCURRENCY:-2} --no-access-log"]
