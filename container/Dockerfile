FROM python:3.15-slim
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY serve.py /app/serve.py
ENV LR_MCP_HOME=/state PYTHONUNBUFFERED=1
EXPOSE 8080
CMD ["python", "/app/serve.py"]
