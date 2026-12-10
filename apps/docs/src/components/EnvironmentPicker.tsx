import { useState } from "react";

// "Which environment?" -- three questions, one recommendation (home page, en and pt-BR).
type Goal = "develop" | "run";
type Size = "one" | "cluster";
type Lang = "en" | "pt-BR";

const base = import.meta.env.BASE_URL.replace(/\/$/, "");

const T = {
  en: {
    q1: "What do you want to do?",
    develop: "Change zc8's code",
    run: "Run zc8 for real users",
    q2: "Where will it run?",
    one: "One machine (Pi, VM, server)",
    cluster: "A Kubernetes cluster",
    q3: "Must it keep running when a machine fails?",
    ha: "Yes, high availability",
    dev: ["Local development (Docker Compose)", "The whole platform on your machine: NATS cluster, every Go service, InfluxDB, MediaMTX, with the API and web app running with hot reload."],
    node: ["Production on one machine (Docker Compose)", "A Raspberry Pi 4/5, a VM or a lab server. One replica of everything; the Go pipeline in one container; Caddy gets the HTTPS certificate."],
    k8s: ["Production on Kubernetes", "Several nodes, replicated storage, Postgres and NATS that survive a node failure, each service scaled on its own."],
  },
  "pt-BR": {
    q1: "O que você quer fazer?",
    develop: "Alterar o código do zc8",
    run: "Rodar o zc8 para usuários reais",
    q2: "Onde ele vai rodar?",
    one: "Uma máquina (Pi, VM, servidor)",
    cluster: "Um cluster Kubernetes",
    q3: "Precisa continuar funcionando se uma máquina falhar?",
    ha: "Sim, alta disponibilidade",
    dev: ["Desenvolvimento local (Docker Compose)", "A plataforma inteira na sua máquina: cluster NATS, todos os serviços Go, InfluxDB, MediaMTX, com a API e o app web rodando com hot reload."],
    node: ["Produção em uma máquina (Docker Compose)", "Um Raspberry Pi 4/5, uma VM ou um servidor de laboratório. Uma réplica de cada coisa; o pipeline Go em um contêiner; o Caddy obtém o certificado HTTPS."],
    k8s: ["Produção em Kubernetes", "Vários nós, armazenamento replicado, Postgres e NATS que sobrevivem à falha de um nó, cada serviço escalado separadamente."],
  },
} as const;

export default function EnvironmentPicker({ lang = "en" }: { lang?: Lang }) {
  const [goal, setGoal] = useState<Goal>("develop");
  const [size, setSize] = useState<Size>("one");
  const [ha, setHa] = useState(false);
  const t = T[lang];
  const prefix = lang === "pt-BR" ? `${base}/pt-br` : base;
  const [title, why, path] =
    goal === "develop"
      ? [...t.dev, "development/local"]
      : size === "one" && !ha
        ? [...t.node, "production/docker-compose"]
        : [...t.k8s, "production/kubernetes/overview"];
  return (
    <div className="env-picker not-content">
      <fieldset>
        <legend>{t.q1}</legend>
        <label>
          <input type="radio" name="goal" checked={goal === "develop"} onChange={() => setGoal("develop")} /> {t.develop}
        </label>
        <label>
          <input type="radio" name="goal" checked={goal === "run"} onChange={() => setGoal("run")} /> {t.run}
        </label>
      </fieldset>
      {goal === "run" && (
        <>
          <fieldset>
            <legend>{t.q2}</legend>
            <label>
              <input type="radio" name="size" checked={size === "one"} onChange={() => setSize("one")} /> {t.one}
            </label>
            <label>
              <input type="radio" name="size" checked={size === "cluster"} onChange={() => setSize("cluster")} /> {t.cluster}
            </label>
          </fieldset>
          <fieldset>
            <legend>{t.q3}</legend>
            <label>
              <input type="checkbox" checked={ha} onChange={(e) => setHa(e.target.checked)} /> {t.ha}
            </label>
          </fieldset>
        </>
      )}
      <div className="result" aria-live="polite">
        <a href={`${prefix}/${path}/`}>{title} →</a>
        <p>{why}</p>
      </div>
    </div>
  );
}
