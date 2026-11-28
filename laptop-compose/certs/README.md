# Optional local CA certificates

For an HTTPS vLLM endpoint signed by a private or self-signed CA, copy the CA
certificate here as `root-ca.pem`:

```sh
cp /path/to/root-ca.pem ./root-ca.pem
chmod 0644 ./root-ca.pem
```

Then set in `.env`:

```dotenv
VLLM_BASE_URL=https://host.docker.internal:8000/v1
NODE_EXTRA_CA_CERTS=/etc/dsh/certs/root-ca.pem
```

Recreate the DSH container so Node reads the trust bundle at startup:

```sh
docker compose up -d --force-recreate dsh
```

The certificate must be PEM encoded. The hostname or IP in `VLLM_BASE_URL` must
also appear in the vLLM server certificate's Subject Alternative Names; trusting
a CA does not bypass hostname verification.

Only CA certificates belong here. **Do not copy the CA private key or vLLM's
private key into this directory.** PEM/CRT/CER files are ignored by Git.
