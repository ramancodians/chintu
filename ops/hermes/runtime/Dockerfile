# syntax=docker/dockerfile:1
ARG HERMES_BASE_IMAGE
FROM ${HERMES_BASE_IMAGE}

ARG HERMES_BASE_IMAGE
USER 0:0
RUN /opt/hermes/.venv/bin/python -c "from importlib.metadata import version; import re, sys; assert re.fullmatch(r'[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}', sys.argv[1]), 'Pass the upstream image by registry digest'; assert re.match(r'^0\.18(?:\.|$)', version('hermes-agent')), 'Expected Hermes v0.18'" "$HERMES_BASE_IMAGE" \
    && install -d -m 0700 -o 10000 -g 10000 /opt/data \
    && install -m 0600 -o 10000 -g 10000 /dev/null /opt/data/.chintu-volume-v1 \
    && install -d -m 0755 /opt/chintu-runtime /run/chintu-ipc

COPY --chmod=0444 ops/hermes/runtime/runtime.py /opt/chintu-runtime/runtime.py
COPY --chmod=0444 ops/hermes/SOUL.md /opt/chintu-runtime/SOUL.md
COPY --chmod=0444 ops/hermes/skills/chintu-reception/SKILL.md /opt/chintu-runtime/chintu-reception.md
COPY --chmod=0444 ops/hermes/skills/chintu-forms/SKILL.md /opt/chintu-runtime/chintu-forms.md
LABEL com.chintu.hermes.runtime="2"
USER 10000:10000
ENTRYPOINT ["/opt/hermes/.venv/bin/python", "/opt/chintu-runtime/runtime.py"]
CMD []
