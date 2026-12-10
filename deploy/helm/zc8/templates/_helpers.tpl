{{- define "zc8.labels" -}}
app.kubernetes.io/part-of: zc8
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
{{- define "zc8.image" -}}
{{ .root.Values.image.registry }}/{{ .name }}:{{ .root.Values.image.tag }}
{{- end }}
{{- define "zc8.instanceVar" -}}
{{- $m := dict "parser" "PARSER_INSTANCE" "data-influxdb3" "OUTPUT_INSTANCE" "push" "OUTPUT_INSTANCE" "dispatcher" "DISPATCHER_INSTANCE" "http-adapter" "ADAPTER_INSTANCE" "upload" "ADAPTER_INSTANCE" "lns" "LNS_INSTANCE" -}}
{{- get $m . -}}
{{- end }}
{{/* Shared env of the API and the Go services */}}
{{- define "zc8.commonEnv" -}}
- name: DATABASE_URL
  valueFrom: { secretKeyRef: { name: {{ .Values.secrets.name }}, key: database-url } }
- name: SECRETS_KEY
  valueFrom: { secretKeyRef: { name: {{ .Values.secrets.name }}, key: secrets-key } }
- name: NATS_URL
  value: {{ .Values.nats.url | quote }}
{{- end }}
