FROM python:3.12-slim
# Minimal image, no package managers needed at runtime, read-only rootfs.
COPY requirements.txt /app/
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY gateway.py /app/gateway.py
RUN useradd -u 1001 -M -N -s /usr/sbin/nologin app
USER 1001
WORKDIR /app
CMD ["uvicorn", "gateway:app", "--host", "0.0.0.0", "--port", "8080"]
