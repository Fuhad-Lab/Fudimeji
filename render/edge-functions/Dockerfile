FROM supabase/edge-runtime:v1.74.0

WORKDIR /home/deno

COPY --chown=deno:deno functions/ /home/deno/functions/

# The main service router listens on :9000 (same as upstream docker-compose).
EXPOSE 9000

CMD ["start", "--main-service", "/home/deno/functions/main"]
