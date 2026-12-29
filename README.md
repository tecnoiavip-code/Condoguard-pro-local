# 🏢 PortalGuard Local

Sistema Profissional de Controle de Acesso para Condomínios — **100% offline**.

Versão local do PortalGuard que substitui o backend cloud (Supabase) por um
backend próprio em **Node.js + Express + SQLite** (`node:sqlite`). O frontend é
idêntico ao original: apenas a camada de dados foi reimplementada por trás de
uma fachada de compatibilidade.

## ✨ Funcionalidades

- 👥 **Gestão de Moradores** — Cadastro completo com fotos e veículos
- 🚪 **Controle de Acesso** — Registro de entrada/saída de visitantes e prestadores
- 📦 **Gerenciamento de Correspondências** — Rastreamento de entregas
- 🖥️ **Gestão de Dispositivos** — Control ID e outros equipamentos
- 📊 **Logs e Relatórios** — Histórico completo de atividades
- 💾 **Backup/Restore** — Exportação e importação (CSV/JSON do banco)
- 🌓 **Dark Mode** — Tema claro/escuro
- 🔍 **Busca Avançada** — Filtros em todas as páginas
- 🔐 **Autenticação Multi-usuário** — Login seguro para porteiros/administradores
- 📡 **Realtime** — Atualização instantânea via SSE (Server-Sent Events)

## 🛠️ Tecnologias

- **Frontend:** React 18, TypeScript, Vite, Tailwind CSS, shadcn/ui, React Hook Form + Zod
- **Backend:** Node.js (≥ 22.5, requer `node:sqlite`), Express, SQLite
- **Testes:** Vitest

## ✅ Requisitos

- Node.js **v22.5 ou superior** (usa o módulo nativo `node:sqlite`). Testado com **v26.4.0**.
- Nenhum banco de dados externo. Nenhum serviço na nuvem.

## 🚀 Como Usar

```sh
# 1. Instale as dependências
npm install

# 2. Inicie em modo desenvolvimento (Vite :5173 + API :8080 com proxy)
npm run dev

# 3. Ou inicie apenas o servidor de produção (API + build servido em :8080)
npm run build
npm start
```

Acesse **http://localhost:5173** (dev) ou **http://localhost:8080** (produção).

### Credenciais padrão (admin)

| Campo  | Valor                     |
| ------ | ------------------------- |
| Email  | `admin@portalguard.local` |
| Senha  | `portaguard@2024`         |

Para personalizar, crie um arquivo `.env.local.seed` a partir do
`.env.local.seed.example` (a senha é armazenada com hash na primeira execução).

## 📂 Dados

- Banco SQLite: `data/portalguard.db`
- Fotos/arquivos: `data/photos/` (buckets `resident-photos`, `mail-photos`,
  `access-photos`)
- Para backup/restore, copie o diretório `data/` com o servidor parado, ou use
  a exportação do painel (relatórios).

## 🏗️ Arquitetura

```
React (páginas/hooks)  →  fachada src/integrations/supabase/client.ts
                                 │  (fetch/SSE, API semelhante ao Supabase)
                                 ▼
                         Express API  server/index.js
                                 │
                                 ▼
                     SQLite (node:sqlite)  server/db.js
```

- As páginas continuam importando de `@/integrations/supabase/client` — a fachada
  implementa `select/insert/update/upsert/delete`, filtros (`eq/neq/gt/gte/lt/lte/
  in/is/like/ilike`), `or()`, storage, auth e canal de realtime via SSE.
- O webhook do leitor Control iD exige segredo compartilhado (`CONTROLID_WEBHOOK_SECRET`
  ou `data/webhook-secret`) e dispositivo cadastrado/ativo.
- Arquivos em `/api/storage/file` só são servidos por URL assinada temporária
  (`POST /api/storage/sign`).

## 🧪 Testes

```sh
npm run typecheck   # TypeScript estrito (tsc --noEmit)
npm test            # Vitest (unidade da fachada + integração HTTP do backend)
npm run build       # Build de produção (TS + Vite)
```

## ⚙️ Scripts

| Script          | Descrição                                          |
| --------------- | -------------------------------------------------- |
| `npm run dev`   | Vite + API com proxy (`:5173` → `:8080`)           |
| `npm start`     | Sobe a API e serve o build em `:8080`              |
| `npm run build` | Build de produção do frontend (`vite build`)        |
| `npm run typecheck` | `tsc --noEmit` (strict)                      |
| `npm test`      | Vitest (unit + integração)                         |

## Dispositivos multi-marca (webhook genérico, LPR e relé HTTP)

O motor de acesso é único e agnóstico de marca (`server/access-engine.js`). Cada
dispositivo cadastrado em **Configurações → Dispositivos** escolhe o protocolo:

- **Control iD PUSH** (`controlid_push`): mantém a paridade atual (push queue,
  `execute_actions.fcgi`, configuração remota, frame e sincronização de
  faces/TAGs).
- **Webhook HTTP genérico** (`generic_webhook`): para câmeras LPR, leitores
  faciais, biométricos, cartão/TAG e integrações de outras marcas.

Cada dispositivo recebe um **token individual** (`webhook_token`), exibido no
card do dispositivo. O endpoint genérico aceita JSON ou form-encoded:

```
POST /api/device-events?deviceId=<serial_ou_id>&secret=<webhook_token>
```

Payloads aceitos (campos flexíveis e aliases comuns):

- **Placa (LPR)**: `{ "plate": "ABC1D23" }` (também `license_plate`,
  `vehicle_plate`, `plate_number`, ou aninhado em `data`/`lpr`/`result`).
- **Credencial**: `{ "credential_type": "face|fingerprint|card|tag",
  "user_id": 123, "user_name": "101 - Nome", "registration": "CPF",
  "card_value": "000123", "confidence": 92 }`.
- **Heartbeat**: `{ "event": "heartbeat" }`.

O servidor decide com as regras do banco (morador ativo, contrato em dia,
bloqueados, visitantes do Novo Cadastro com confirmação da portaria) e responde
`allow: true/false`. Para acionar o portão, cada dispositivo tem seu relé
configurável no formulário (`gate_config`):

- `relay_url`, `relay_method` (`POST`/`GET`), `relay_token` (Bearer) e
  `relay_channel` — usados por qualquer marca via HTTP.
- Em dispositivos Control iD, `relay_action` (`sec_box`/`door`), `sec_box_id` e
  `door_id` substituem os padrões de ambiente.

Regras de LPR: placa normalizada (Mercosul/antiga) é procurada em
`residents.vehicle_plate` e na tabela `vehicles`; placa em dois cadastros é
ambígua e negada; contrato vencido é negado. Visita com veículo já confirmada
registra a saída na leitura seguinte; visita pré-cadastrada gera pedido de
liberação para a portaria. Nesta fase, a sincronização de pessoas (faces/TAGs)
continua sendo específica do Control iD.

## Dispositivos Control iD

O botão **Configurador Control iD** (Configurações → Dispositivos) baixa um HTML
autônomo que deve ser aberto no PC da portaria, na mesma rede dos equipamentos. Ele
grava no flash de cada dispositivo o Servidor Push apontando para este servidor
local, habilitando o envio de eventos de identificação (facial e TAG).

### Quem libera o portão

O motor do PortalGuard é a **única autoridade de liberação**. O equipamento
envia o evento de identificação e o servidor aplica as regras do banco — morador
ativo, contrato em dia, lista de bloqueados e regra de visitantes — antes de
responder `event 7` (abrir) ou `event 6` (negar). O `event 7` vindo do
equipamento **não** é aceito como fallback, e um usuário que existe apenas no
equipamento é negado.

Há dois caminhos de reconhecimento, e ambos terminam no motor:

1. **Identificação local do iDFace (Pro Mode).** O equipamento reconhece o
   morador pelo template gravado e envia o `user_id`. É o caminho com prova de
   vida (RGB + IR).
2. **Motor central do PortalGuard.** Quando o equipamento envia `event 3`
   (não identificou, `user_id=0`), o servidor puxa o frame da câmera e compara
   com as fotos do cadastro. **Este é o caminho habilitado por padrão**, porque
   é o que funciona nesta instalação.

Os moradores precisam estar cadastrados **com foto no iDFace** para o caminho
local. Use **Configurações → Dispositivos → Sincronizar Tudo** depois de
cadastrar/alterar fotos.

Fotos de cadastro muito próximas (rosto encostando nas bordas) também entram no
índice do motor central: ele adiciona uma borda neutra e tenta detectar de novo,
para que nenhum morador com foto fique fora do reconhecimento.

Se o banco não responder em até 2,5 s, o padrão é **negar** (o motor decide).
`PORTALGUARD_ACCESS_FAIL_OPEN=1` restaura a liberação de emergência.

### Prestadores e visitantes do Novo Cadastro

Prestadores fixos e domésticos cadastrados na **área de moradores**
(`person_type = prestador` ou `empregado`) continuam liberados automaticamente.

Já os prestadores de serviço e visitantes cadastrados no formulário do **Novo
Cadastro** não abrem pelo reconhecimento facial: cada leitura gera um pedido na
tela da portaria. A portaria confirma o acesso e escolhe o morador/apartamento
de destino; somente depois disso o motor aciona o relé. O endereço escolhido
fica registrado na entrada, e a saída é registrada na leitura seguinte, sem nova
confirmação.

Prestadores fixos e domésticos também geram registro em **Logs de Acesso**: a
primeira leitura abre a entrada (a pessoa aparece em "Ativos no Condomínio") e a
leitura seguinte registra a saída, mantendo o histórico de entrada/saída para
controle e relatórios.

### Desativar um dispositivo

No card do dispositivo (**Configurações → Dispositivos**), o botão **Desativar**
suspende na hora as funções do motor para aquele leitor: identificações são
negadas, pedidos de liberação pendentes são cancelados, comandos de abertura
remota/configuração não são entregues e a captura de frame fica bloqueada.
**Ativar** restaura o funcionamento.

### iDFace e prova de vida

O configurador grava `face_id.liveness_mode = "1"` (modo rigoroso) e
`limit_identification_to_display_region = "0"` (identifica em todo o campo de
visão da câmera). Quando o iDFace identifica localmente, a prova de vida está no
caminho.

O frame RGB usado pelo motor central **não** tem prova de vida. Para exigir que
a liberação só aconteça pela identificação local do iDFace (com liveness),
defina `PORTALGUARD_FACE_CENTRAL_RESIDENT_AUTO_OPEN=0` — nesse modo, um rosto
reconhecido apenas no servidor não abre o portão. Visitantes reconhecidos nesse
caminho continuam gerando pedido de liberação para a portaria.

| Variável | Efeito |
| -------- | ------ |
| `VITE_CONTROLID_HOST` | `ip:porta` gravado no configurador. Padrão: o endereço usado no navegador, ou `127.0.0.1:8080`. |
| `CONTROLID_AUTO_REFRESH` | `1` reativa o reenvio periódico da configuração. Desativado por padrão, porque o configurador já grava no flash e o reenvio sobrescreve. |
| `CONTROLID_LIVENESS_MODE` | `1` (padrão) grava prova de vida rigorosa no iDFace; `0` usa o modo normal de fábrica. |
| `CONTROLID_LIMIT_FACE_REGION` | `1` limita a identificação local à região da tela; `0` (padrão) usa todo o campo de visão da câmera. |
| `CONTROLID_FACE_SIMILARITY_THRESHOLD` | Opcional. Grava `bio_id.similarity_threshold_1ton` (padrão de fábrica `12300`). Teste `12800`–`13200` para reduzir falso aceite. |
| `PORTALGUARD_DEVICE_MIN_CONFIDENCE` | Opcional. Confiança mínima do `confidence` enviado pelo iDFace para liberar. `0` desliga. Calibre com leituras reais antes de ativar. |
| `PORTALGUARD_FACE_MATCH_MARGIN` | Margem mínima entre o melhor e o segundo candidato no motor central (padrão `0.05`). |
| `PORTALGUARD_FACE_DETECTOR_INPUT` | Resolução de entrada do detector facial (padrão `416`). Valores maiores ajudam rostos pequenos/afastados. |
| `PORTALGUARD_FACE_DETECTOR_FALLBACK_INPUT` | Segunda tentativa do detector para rostos pequenos (padrão `512`). |
| `PORTALGUARD_FACE_DETECTOR_PAD` | Borda neutra adicionada ao redor da imagem quando o rosto encosta nas bordas, em fração da imagem (padrão `0.25`). |
| `PORTALGUARD_ALLOW_DEVICE_LOCAL_USERS` | `1` volta a liberar usuários cadastrados somente no equipamento. **Não recomendado**: tira a decisão do motor. |
| `PORTALGUARD_ACCESS_FAIL_OPEN` | `1` libera quando o banco não responde (emergência). Padrão: nega. |
| `PORTALGUARD_FACE_CENTRAL_RESIDENT_AUTO_OPEN` | `0` exige a identificação local do iDFace (com prova de vida) para liberar morador; o motor central só gera pedido para visitantes. Padrão `1`: o motor central também libera morador pelo frame RGB (sem prova de vida). |

# Condoguard-pro-local
