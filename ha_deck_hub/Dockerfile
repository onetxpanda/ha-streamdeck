FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-dejavu-core \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt

COPY config.yaml /app/config.yaml
COPY agent_pkg /app/agent_pkg
COPY hub /app/hub
COPY run.sh /run.sh
RUN chmod +x /run.sh && find /app -name __pycache__ -prune -exec rm -rf {} +

CMD ["/run.sh"]
