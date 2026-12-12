# syntax=docker/dockerfile:1
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SENTINELOPS_DATABASE_URL=sqlite:////data/sentinelops.db

WORKDIR /srv/sentinelops

RUN groupadd --system --gid 10001 sentinelops \
    && useradd --system --uid 10001 --gid sentinelops --no-create-home sentinelops \
    && mkdir -p /data \
    && chown sentinelops:sentinelops /data

COPY requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app

USER 10001:10001

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD python -c "from urllib.request import urlopen; urlopen('http://127.0.0.1:8000/health', timeout=2)" || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
