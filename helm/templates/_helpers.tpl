{{/* Name of every object in the release. */}}
{{- define "audit.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Pod selector labels. Selectors are immutable: never change these after the first install. */}}
{{- define "audit.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Common labels. */}}
{{- define "audit.labels" -}}
{{ include "audit.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | trunc 63 | trimSuffix "-" | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Restricted container security context, shared by every container. */}}
{{- define "audit.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end -}}

{{/* "true" when an update is blue/green. Not with KEDA: up to two Pods of each version would need more connections than the
database allows the role. */}}
{{- define "audit.blueGreen" -}}
{{- if and .Values.blueGreen.enabled (not .Values.keda.enabled) }}true{{ end }}
{{- end -}}

{{/* The Pod spec of the smoke test. Takes "root" and "service", the name of the Service it asks. */}}
{{- define "audit.smokeTestPod" -}}
restartPolicy: Never
automountServiceAccountToken: false
securityContext:
  runAsNonRoot: true
  runAsUser: 65534
  runAsGroup: 65534
  seccompProfile:
    type: RuntimeDefault
containers:
  - name: smoke-test
    image: {{ .root.Values.smokeTest.image }}
    command:
      - sh
      - -ec
      - |
        api="http://{{ .service }}:{{ .root.Values.service.port }}"
        # The network rules of a new Pod hold a moment after it starts: its first connection may be refused.
        for attempt in 1 2 3 4 5; do
          if wget -q -T 5 -O /dev/null "$api{{ .root.Values.probes.readiness.path }}"; then break; fi
          sleep 2
        done
        echo "ready";     wget -q -T 5 -O - "$api{{ .root.Values.probes.readiness.path }}"
        echo "protected"; wget -T 5 -S -O /dev/null "$api/v1/audit" 2>&1 | grep 'HTTP/1.1 401'
        echo "all passed"
    resources:
      requests:
        cpu: 10m
        memory: 16Mi
      limits:
        memory: 32Mi
    securityContext:
      {{- include "audit.containerSecurityContext" .root | nindent 6 }}
{{- end -}}
