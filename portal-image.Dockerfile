# Corporate-styled portal image: portal.py + the static brand-web page.
#   podman build -t registry.example.com/dsh/portal:1.1 .
FROM python:3.12-slim
COPY requirements.txt /app/
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY portal/portal.py /app/portal.py
COPY brand-web /srv/brand-web
ENV BRAND_WEB_DIR=/srv/brand-web
WORKDIR /app
CMD ["uvicorn", "portal:app", "--host", "0.0.0.0", "--port", "8000"]
