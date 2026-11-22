return {
  name = "dsh-quota",
  fields = {
    { config = {
        type = "record",
        fields = {
          { limit          = { type = "number", default = 5000, gt = 0 } },
          { window_seconds = { type = "number", default = 3600, gt = 0 } },
          { redis_host     = { type = "string", required = true } },
          { redis_port     = { type = "number", default = 6379, gt = 0 } },
        },
    } },
  },
}
