// Motor de decisão de acesso do PortalGuard.
// Agnóstico de marca/protocolo: recebe credenciais normalizadas (rosto, digital,
// cartão, TAG, documento, placa) e decide com base no banco local. Os adaptadores
// de dispositivo apenas traduzem o payload de cada equipamento para este formato.

const DECISION_TIMEOUT_MS = Number(process.env.PORTALGUARD_DECISION_TIMEOUT_MS || 1500);

export const normalizeName = (value) =>
  String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// O leitor grava o nome como "<apartamento> - <pessoa>". O apartamento pode ser
// "101" ou "SALINAS 97", então não dá para assumir que começa com número.
export const splitDeviceUserName = (value) => {
  const text = String(value ?? '').trim();
  const match = text.match(/\s[-–—]\s/);
  if (!match || match.index === undefined || match.index <= 0) {
    return { apartment: '', name: text };
  }
  return {
    apartment: text.slice(0, match.index).trim(),
    name: text.slice(match.index + match[0].length).trim(),
  };
};

export const VISITOR_ACCESS_TYPES = ['visitor', 'service_provider', 'delivery'];

export const normalizeDocument = (value) =>
  String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');

export const normalizePlate = (value) =>
  String(value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');

export const hardwareIdFor = (value) => {
  let hash = 0;
  const str = String(value ?? '');
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(hash);
};

// Identidade de visitante é SEMPRE pelo documento normalizado. Nome não é
// chave de identidade: homônimos poderiam abrir o portão para a pessoa errada.
export const visitorSubjectKey = (document) => {
  const doc = normalizeDocument(document);
  return doc.length >= 4 ? `doc:${doc}` : null;
};

export const plateSubjectKey = (plate) => {
  const norm = normalizePlate(plate);
  return norm.length >= 4 ? `plate:${norm}` : null;
};

const storedPhotoUrl = (value) => {
  const url = String(value || '');
  return url.startsWith('data:') ? null : (url || null);
};

export function createAccessEngine({ db, now, genId, notifyRealtime, env = process.env }) {
  // Se o banco não responder dentro do tempo, negar é o padrão (o motor decide).
  // PORTALGUARD_ACCESS_FAIL_OPEN=1 restaura a liberação de emergência.
  const ACCESS_FAIL_OPEN = env.PORTALGUARD_ACCESS_FAIL_OPEN === '1';
  // O motor do PortalGuard é a ÚNICA autoridade de liberação. O equipamento
  // identifica (com prova de vida, no iDFace) e pergunta; quem concede ou nega é
  // o servidor, com as regras do banco. Por padrão, um usuário que existe apenas
  // no equipamento NÃO é liberado. Para voltar ao comportamento antigo:
  // PORTALGUARD_ALLOW_DEVICE_LOCAL_USERS=1.
  const ALLOW_DEVICE_LOCAL_USERS = env.PORTALGUARD_ALLOW_DEVICE_LOCAL_USERS === '1';

  // ============= LIBERAÇÃO DE USO ÚNICO (NOVO CADASTRO) =============
  // Cada visita concluída exige uma nova liberação da portaria. O leitor serve
  // para entrada e saída: a primeira leitura confirma a entrada (janela de
  // tolerância após o cadastro) e a seguinte registra a saída.
  const FACIAL_SCAN_DEBOUNCE_MS = Number(env.PORTALGUARD_FACIAL_SCAN_DEBOUNCE_MS || 30000);
  const FACIAL_REQUEST_TTL_MS = Number(env.PORTALGUARD_FACIAL_REQUEST_TTL_MS || 300000);
  const FACIAL_DENY_COOLDOWN_MS = Number(env.PORTALGUARD_FACIAL_DENY_COOLDOWN_MS || 60000);

  // O cadastro grava o morador no equipamento com id = |hashCode(resident.id)|.
  // Mapear o user_id devolvido pelo equipamento direto para o morador evita
  // depender do nome (homônimos, nome editado, acento) e é mais preciso.
  const findResidentByDeviceUserId = (deviceUserId) => {
    const uid = Number(deviceUserId) || 0;
    if (!uid) return null;
    try {
      const rows = db.prepare(
        'SELECT id, name, apartment, contract_type, contract_end_date, person_type, vehicle_tag FROM residents',
      ).all();
      return rows.find((row) => hardwareIdFor(row.id) === uid) || null;
    } catch {
      return null;
    }
  };

  const visitorSubjectFromEntry = (row) => {
    const subjectKey = visitorSubjectKey(row.visitor_document);
    if (!subjectKey) return null;
    return {
      subjectKey,
      entryId: row.id || null,
      name: row.visitor_name,
      document: row.visitor_document,
      visitorType: row.visitor_type,
      photoUrl: row.photo_url || null,
    };
  };

  const latestVisitorEntryByDocument = (document) => {
    const norm = normalizeDocument(document);
    if (norm.length < 4) return null;
    try {
      return db.prepare(`SELECT id, visitor_name, visitor_document, visitor_type, photo_url, entry_time
        FROM access_entries
        WHERE visitor_document_norm = ?
          AND visitor_type IN ('visitor', 'service_provider', 'delivery')
        ORDER BY entry_time DESC
        LIMIT 1`).get(norm) || null;
    } catch {
      return null;
    }
  };

  // Procura um cadastro do Novo Cadastro pelo que o equipamento enviou. O leitor
  // pode mandar o documento em `registration`, o id interno (hash de `sp-<doc>`)
  // ou apenas o nome. Busca por nome é exata e rejeita homônimos ambíguos.
  const findVisitorSubject = ({ registration, userName, userId } = {}) => {
    const reg = normalizeDocument(registration);
    const rawName = splitDeviceUserName(userName).name || String(userName || '').trim();
    const name = normalizeName(rawName);
    const uid = Number(userId) || 0;
    if (!reg && !name && !uid) return null;

    if (reg.length >= 4) {
      const row = latestVisitorEntryByDocument(reg);
      if (row) return visitorSubjectFromEntry(row);
    }

    if (uid > 0) {
      try {
        const docs = db.prepare(`SELECT visitor_document, MAX(entry_time) AS last_entry
          FROM access_entries
          WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
            AND visitor_document IS NOT NULL AND trim(visitor_document) != ''
          GROUP BY visitor_document
          ORDER BY last_entry DESC`).all();
        const match = docs.find((row) => {
          if (!visitorSubjectKey(row.visitor_document)) return false;
          const raw = String(row.visitor_document);
          const norm = normalizeDocument(raw);
          return hardwareIdFor(`sp-${raw}`) === uid
            || (norm && hardwareIdFor(`sp-${norm}`) === uid);
        });
        if (match) {
          const row = latestVisitorEntryByDocument(match.visitor_document);
          if (row) return visitorSubjectFromEntry(row);
        }
      } catch { /* segue sem uid */ }
    }

    if (name) {
      let rows = [];
      try {
        rows = db.prepare(`SELECT id, visitor_name, visitor_document, visitor_type, photo_url, entry_time
          FROM access_entries
          WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
            AND lower(trim(visitor_name)) = lower(trim(?))
          ORDER BY entry_time DESC`).all(rawName);
      } catch { rows = []; }
      if (rows.length === 0) {
        try {
          const distinctNames = db.prepare(`SELECT DISTINCT visitor_name FROM access_entries
            WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
              AND visitor_name IS NOT NULL AND trim(visitor_name) != ''`).all();
          for (const entry of distinctNames) {
            if (normalizeName(entry.visitor_name) !== name) continue;
            const found = db.prepare(`SELECT id, visitor_name, visitor_document, visitor_type, photo_url, entry_time
              FROM access_entries
              WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
                AND visitor_name = ?
              ORDER BY entry_time DESC`).all(entry.visitor_name);
            rows.push(...found);
          }
          rows.sort((a, b) => String(b.entry_time || '').localeCompare(String(a.entry_time || '')));
        } catch { /* segue sem nome */ }
      }
      const candidates = rows.filter((row) => visitorSubjectKey(row.visitor_document));
      if (candidates.length > 0) {
        const uniqueKeys = new Set(candidates.map((row) => visitorSubjectKey(row.visitor_document)));
        if (uniqueKeys.size > 1) return { ambiguous: true, name: rawName };
        return visitorSubjectFromEntry(candidates[0]);
      }
    }
    return null;
  };

  const isBlockedVisitor = (subject) => {
    try {
      const rows = db.prepare('SELECT visitor_document, visitor_name FROM blocked_visitors WHERE is_active = 1').all();
      const doc = normalizeDocument(subject.document);
      const name = normalizeName(subject.name);
      return rows.some((b) => {
        const blockedDoc = normalizeDocument(b.visitor_document);
        return (doc && blockedDoc && doc === blockedDoc)
          || (name && normalizeName(b.visitor_name) === name);
      });
    } catch {
      return false;
    }
  };

  const loadVisitorEntries = (subject) => {
    try {
      const doc = normalizeDocument(subject?.document || String(subject?.subjectKey || '').replace(/^doc:/, ''));
      if (doc.length < 4) return [];
      return db.prepare(`SELECT * FROM access_entries
        WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
          AND visitor_document_norm = ?
        ORDER BY entry_time DESC`).all(doc);
    } catch {
      return [];
    }
  };

  const createPendingRelease = ({
    deviceId,
    subjectKey,
    visitorName,
    visitorDocument,
    visitorType,
    template,
    photoTemplate,
    subject,
  }) => {
    const ts = now();
    const pending = db.prepare(`SELECT * FROM facial_release_requests
      WHERE subject_key = ? AND status = 'pending'
      ORDER BY requested_at DESC LIMIT 1`).get(subjectKey);

    if (pending) {
      const pendingAge = Date.now() - new Date(pending.requested_at).getTime();
      if (pendingAge <= FACIAL_REQUEST_TTL_MS) {
        db.prepare('UPDATE facial_release_requests SET requested_at = ?, match_distance = ?, match_source = ? WHERE id = ?')
          .run(ts, subject.distance ?? null, subject.source || 'face', pending.id);
        return { status: 'pending', id: pending.id };
      }
      db.prepare("UPDATE facial_release_requests SET status = 'expired', resolved_at = ? WHERE id = ?").run(ts, pending.id);
    }

    const denied = db.prepare(`SELECT * FROM facial_release_requests
      WHERE subject_key = ? AND status = 'denied'
      ORDER BY resolved_at DESC LIMIT 1`).get(subjectKey);
    if (denied?.resolved_at && (Date.now() - new Date(denied.resolved_at).getTime()) < FACIAL_DENY_COOLDOWN_MS) {
      return { status: 'denied' };
    }

    const requestId = genId();
    const rawPhotoUrl = photoTemplate?.photo_url || subject.photoUrl || null;
    const photoUrl = storedPhotoUrl(rawPhotoUrl);
    const photoEntryId = photoUrl ? null : (photoTemplate?.id || subject.entryId || null);
    db.prepare(`INSERT INTO facial_release_requests (
        id, device_id, subject_key, visitor_name, visitor_document, visitor_type,
        apartment, resident_id, resident_name, photo_url, photo_entry_id, company, vehicle_plate,
        vehicle_model, vehicle_color, purpose, badge_number, match_source, match_distance,
        status, requested_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      requestId,
      deviceId || null,
      subjectKey,
      visitorName,
      visitorDocument || template?.visitor_document || null,
      visitorType || template?.visitor_type || 'visitor',
      template?.apartment || '',
      template?.resident_id || null,
      template?.resident_name || null,
      photoUrl,
      photoEntryId,
      template?.company || null,
      template?.vehicle_plate || null,
      template?.vehicle_model || null,
      template?.vehicle_color || null,
      template?.purpose || null,
      template?.badge_number || null,
      subject.source || 'face',
      subject.distance ?? null,
      'pending',
      ts,
    );

    const row = db.prepare('SELECT * FROM facial_release_requests WHERE id = ?').get(requestId);
    notifyRealtime('facial_release_requests', 'INSERT', row);
    return { status: 'pending', id: requestId };
  };

  const decideVisitorAccess = (deviceId, subject) => {
    if (!subject?.subjectKey) return null;

    const visitorName = String(subject.name || '').trim().slice(0, 200) || 'Visitante';
    const base = {
      resident: visitorName,
      resident_name: visitorName,
      resolved_user_id: subject.document ? hardwareIdFor(`sp-${subject.document}`) : 0,
      visitor_subject: subject,
    };

    if (isBlockedVisitor(subject)) {
      return { ...base, allow: false, reason: 'Pessoa bloqueada', source: 'db', visitor_action: 'blocked' };
    }

    const entries = loadVisitorEntries(subject);
    const template = entries[0] || null;
    const photoTemplate = entries.find((entry) => entry.photo_url) || template;
    const active = entries.find((entry) => !entry.exit_time);

    if (active) {
      const nowMs = Date.now();
      const scanAge = active.entry_scan_at ? nowMs - new Date(active.entry_scan_at).getTime() : null;

      // O leitor pode capturar o mesmo rosto mais de uma vez em segundos: não
      // transformar a segunda leitura em saída.
      if (scanAge !== null && scanAge < FACIAL_SCAN_DEBOUNCE_MS) {
        return { ...base, allow: false, reason: 'Leitura duplicada - aguarde', source: 'db', visitor_action: 'duplicate', visitor_entry_id: active.id };
      }

      // Já entrou (a portaria liberou esta visita): a leitura seguinte é a saída.
      if (active.entry_scan_at) {
        return { ...base, allow: true, reason: 'Saída registrada', source: 'db', visitor_action: 'exit', visitor_entry_id: active.id };
      }

      // Cadastro do Novo Cadastro ainda NÃO confirmado pela portaria. Mesmo que
      // o formulário já tenha criado a entrada, o portão só abre depois da
      // confirmação da portaria (com o endereço de destino).
    }

    const release = createPendingRelease({
      deviceId,
      subjectKey: subject.subjectKey,
      visitorName,
      visitorDocument: subject.document || template?.visitor_document || null,
      visitorType: subject.visitorType || template?.visitor_type || 'visitor',
      template,
      photoTemplate,
      subject,
    });

    if (release.status === 'denied') {
      return { ...base, allow: false, reason: 'Liberação negada recentemente', source: 'db', visitor_action: 'denied' };
    }
    return { ...base, allow: false, reason: 'Aguardando liberação da portaria', source: 'db', visitor_action: 'pending', release_request_id: release.id };
  };

  const closeVisitorEntry = (entryId) => {
    if (!entryId) return;
    try {
      const entry = db.prepare('SELECT * FROM access_entries WHERE id = ?').get(entryId);
      if (!entry || entry.exit_time) return;
      const ts = now();
      db.prepare('UPDATE access_entries SET exit_time = ?, entry_scan_at = COALESCE(entry_scan_at, entry_time, ?) WHERE id = ?')
        .run(ts, ts, entryId);
      const updated = db.prepare('SELECT * FROM access_entries WHERE id = ?').get(entryId);
      notifyRealtime('access_entries', 'UPDATE',
        { ...updated, auto_recognized: !!updated.auto_recognized },
        { ...entry, auto_recognized: !!entry.auto_recognized });
    } catch (e) {
      console.error('closeVisitorEntry error:', e);
    }
  };

  // Prestador de servico fixo / empregado domestico reconhecido pelo leitor:
  // registra ENTRADA e SAIDA no log de acesso (access_entries) para controle e
  // relatorios. A primeira leitura abre a passagem (entrada); a leitura
  // seguinte, fora da janela anti-duplicacao, registra a saida. Moradores nao
  // geram registro.
  const recordCollaboratorAccess = (residentId) => {
    try {
      if (!residentId) return;
      const resident = db.prepare('SELECT id, name, apartment, person_type, cpf FROM residents WHERE id = ?').get(residentId);
      if (!resident) return;
      const personType = String(resident.person_type || 'morador');
      if (personType === 'morador') return;

      const nowMs = Date.now();
      const last = db.prepare(`SELECT * FROM access_entries
        WHERE resident_id = ? AND visitor_type IN ('service_provider', 'visitor', 'delivery')
        ORDER BY entry_time DESC LIMIT 1`).get(resident.id);
      const lastEventAt = last?.exit_time || last?.entry_time;
      const lastEventMs = lastEventAt ? new Date(lastEventAt).getTime() : 0;
      // O leitor pode enviar a mesma leitura mais de uma vez em segundos.
      if (last && lastEventMs && (nowMs - lastEventMs) < FACIAL_SCAN_DEBOUNCE_MS) return;

      const ts = now();
      const name = resident.name || '';

      if (last && !last.exit_time) {
        // Já está dentro: esta leitura registra a saída.
        db.prepare(`UPDATE access_entries
          SET exit_time = ?, entry_scan_at = COALESCE(entry_scan_at, entry_time, ?)
          WHERE id = ?`).run(ts, ts, last.id);
        const updated = db.prepare('SELECT * FROM access_entries WHERE id = ?').get(last.id);
        notifyRealtime('access_entries', 'UPDATE',
          { ...updated, auto_recognized: !!updated.auto_recognized },
          { ...last, auto_recognized: !!last.auto_recognized });
        return;
      }

      // Nova passagem: registra a entrada (fica aberta até a leitura de saída).
      const id = genId();
      const label = personType === 'prestador' ? 'prestador de serviço' : 'empregado doméstico';
      db.prepare(`INSERT INTO access_entries (
        id, apartment, auto_recognized, badge_number, company, entry_time, entry_scan_at, exit_time,
        notes, photo_url, purpose, registered_by, resident_id, resident_name,
        vehicle_color, vehicle_model, vehicle_plate, visitor_document, visitor_document_norm, visitor_name, visitor_type
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, resident.apartment || '', 1, null, null, ts, ts, null,
        `Entrada automática (leitor) - ${label}`,
        null, null, null, resident.id, name,
        null, null, null, resident.cpf || '', normalizeDocument(resident.cpf) || null, name, 'service_provider'
      );
      const inserted = db.prepare('SELECT * FROM access_entries WHERE id = ?').get(id);
      notifyRealtime('access_entries', 'INSERT', { ...inserted, auto_recognized: !!inserted.auto_recognized });
    } catch (e) {
      console.error('recordCollaboratorAccess error:', e);
    }
  };

  // Motor central para credenciais identificadas (rosto/digital/cartão/TAG/nome).
  // O payload aceito é o formato normalizado interno:
  // { event, card_value, user_id, user_name, name, registration, confidence }
  const evaluateAccess = async (payload = {}) => {
    const work = (async () => {
      const incomingEvent = Number.parseInt(String(payload?.event ?? '0'), 10);
      const rawCardValue = String(payload?.card_value ?? '');
      const cardValue = String(rawCardValue).trim().slice(0, 100).replace(/^0+/, '');
      const userName = String(payload?.user_name || payload?.name || '').trim().slice(0, 200);
      const deviceUserId = Number.parseInt(String(payload?.user_id ?? '0'), 10) || 0;
      let resident = null;

      // TAG: consulta os DOIS formatos (com e sem zeros à esquerda), pois o
      // equipamento pode enviar "0001234" e o banco gravar "1234" (ou o contrário).
      if ((cardValue && cardValue !== '0') || rawCardValue) {
        const cleanCardValue = rawCardValue.trim().slice(0, 100);
        const candidates = Array.from(new Set([cleanCardValue, cardValue].filter(Boolean)));
        const placeholders = candidates.map(() => '?').join(',');
        resident = db.prepare(
          `SELECT id, name, apartment, contract_type, contract_end_date, person_type, vehicle_tag FROM residents WHERE vehicle_tag IN (${placeholders}) LIMIT 1`
        ).get(...candidates) || null;
      }

      // Identificação local do equipamento (com prova de vida): o user_id é o
      // hash do UUID do morador. É a via mais precisa e não depende do nome.
      if (!resident && deviceUserId > 0) {
        resident = findResidentByDeviceUserId(deviceUserId);
      }

      let ambiguousIdentity = false;
      if (!resident && userName) {
        const { apartment: apt, name: rawName } = splitDeviceUserName(userName);
        if (apt && rawName) {
          const target = normalizeName(rawName);
          // Visitante cadastrado no Novo Cadastro tem prioridade sobre o nome
          // do morador: primeiro pelo documento/id informado pelo leitor.
          const registeredVisitor = findVisitorSubject({
            registration: payload?.registration,
            userId: payload?.user_id,
          });
          if (registeredVisitor?.ambiguous) {
            ambiguousIdentity = true;
          } else if (!registeredVisitor) {
            const namedVisitor = findVisitorSubject({ userName });
            if (namedVisitor?.ambiguous) {
              ambiguousIdentity = true;
            } else if (!namedVisitor) {
              // Morador: apartamento exato + nome exato (sem substring). Se
              // houver mais de um cadastro com o mesmo nome no apartamento,
              // recusa para não abrir para a pessoa errada.
              const rows = db.prepare(
                "SELECT id, name, apartment, contract_type, contract_end_date, person_type FROM residents WHERE TRIM(apartment) = ? COLLATE NOCASE"
              ).all(apt.trim());
              const exact = rows.filter((r) => normalizeName(r.name) === target);
              if (exact.length === 1) resident = exact[0];
              else if (exact.length > 1) ambiguousIdentity = true;
            }
          }
        }
      }
      if (!resident && ambiguousIdentity) {
        return { allow: false, reason: 'Cadastro ambíguo: identifique pelo documento', source: 'db' };
      }

      if (resident) {
        // Dados do morador encontrado retornados junto da decisão para que a
        // resposta do equipamento use o nome real do banco (event 7).
        const found = {
          allow: true,
          reason: 'Morador ativo',
          source: 'db',
          resident: resident.name,
          resident_name: resident.name,
          resident_id: resident.id,
          // ID numérico que o equipamento usa para esse morador (não o UUID interno).
          resolved_user_id: hardwareIdFor(resident.id),
          person_type: resident.person_type || 'morador',
          apartment: resident.apartment || null,
        };
        if (resident.contract_end_date) {
          const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10); // America/Sao_Paulo
          if (resident.contract_end_date < today) {
            return { ...found, allow: false, reason: 'Contrato vencido' };
          }
        }
        if (resident.person_type && resident.person_type !== 'morador') {
          return { ...found, reason: 'Acesso autorizado - colaborador ativo' };
        }
        return found;
      }

      // Not a resident: check restriction list by name/document
      if (userName || payload?.registration) {
        const cleanName = userName ? (splitDeviceUserName(userName).name || userName) : '';
        const cleanNameNorm = normalizeName(cleanName);
        const incomingDoc = normalizeDocument(payload?.registration);
        try {
          const blockedRows = db.prepare('SELECT visitor_document, visitor_name FROM blocked_visitors WHERE is_active = 1').all();
          const blocked = blockedRows.find((b) => {
            const bDoc = normalizeDocument(b.visitor_document);
            if (incomingDoc.length >= 4 && bDoc && incomingDoc === bDoc) return true;
            return cleanNameNorm && normalizeName(b.visitor_name) === cleanNameNorm;
          });
          if (blocked) return { allow: false, reason: 'Pessoa bloqueada', source: 'db' };
        } catch { /* segue */ }
      }

      if (incomingEvent === 3 || incomingEvent === 6) {
        return { allow: false, reason: 'Não identificado', source: 'db', not_identified: true };
      }

      // O equipamento identificou alguém que não é morador: pode ser um cadastro
      // do Novo Cadastro (visitante/prestador/entregador). A regra de uso único é
      // aplicada depois, no fluxo de liberação.
      const visitorSubject = findVisitorSubject({
        registration: payload?.registration,
        userName,
        userId: payload?.user_id,
      });
      if (visitorSubject?.ambiguous) {
        return { allow: false, reason: 'Cadastro de visitante ambíguo: use o documento', source: 'db' };
      }
      if (visitorSubject) {
        return { allow: false, reason: 'Visitante reconhecido', source: 'db', visitor_subject: visitorSubject };
      }

      // Known by the device (staff, service providers registered locally).
      // O motor do PortalGuard não delega essa decisão ao equipamento: sem
      // cadastro/regra no banco, nega e a portaria libera manualmente.
      if (ALLOW_DEVICE_LOCAL_USERS) {
        return { allow: true, reason: 'Cadastro no equipamento', source: 'db' };
      }
      return {
        allow: false,
        reason: 'Usuário não cadastrado no PortalGuard',
        source: 'db',
        unknown_device_user: true,
      };
    })();

    const timeout = new Promise((resolve) =>
      setTimeout(
        () => resolve(
          ACCESS_FAIL_OPEN
            ? { allow: true, reason: 'Timeout - liberação de emergência', source: 'fallback' }
            : { allow: false, reason: 'Motor indisponível (timeout)', source: 'fallback' },
        ),
        DECISION_TIMEOUT_MS,
      )
    );
    try {
      return await Promise.race([work, timeout]);
    } catch (e) {
      console.error('Central decision error:', e);
      return ACCESS_FAIL_OPEN
        ? { allow: true, reason: 'Erro - liberação de emergência', source: 'fallback' }
        : { allow: false, reason: 'Erro no motor de decisão', source: 'fallback' };
    }
  };

  // Decide acesso por placa (câmeras LPR). Regras:
  // - Morador com a placa em `residents.vehicle_plate` ou na tabela `vehicles`.
  // - Contrato vencido bloqueia; placa ambígua (dois cadastros) nega.
  // - Veículo de visita ativa confirmada registra a saída; visita pré-cadastrada
  //   ainda não confirmada gera pedido de liberação para a portaria.
  const evaluatePlateAccess = async (rawPlate, options = {}) => {
    const deviceId = options.deviceId || null;
    const work = (async () => {
      const plate = normalizePlate(rawPlate);
      if (plate.length < 4) {
        return { allow: false, reason: 'Placa inválida', source: 'db', credential_type: 'plate' };
      }

      // 1) Moradores (campo direto do cadastro) + tabela de veículos, sempre
      // considerando as duas fontes juntas: placa em dois cadastros é ambígua.
      let resident = null;
      const matchedResidentIds = new Set();
      try {
        const rows = db.prepare(`SELECT id, vehicle_plate FROM residents
          WHERE vehicle_plate IS NOT NULL AND trim(vehicle_plate) != ''`).all();
        for (const row of rows) {
          if (normalizePlate(row.vehicle_plate) === plate) matchedResidentIds.add(row.id);
        }
      } catch { /* segue */ }
      try {
        const vehicles = db.prepare(`SELECT plate, resident_id FROM vehicles
          WHERE plate IS NOT NULL AND trim(plate) != ''`).all();
        for (const vehicle of vehicles) {
          if (normalizePlate(vehicle.plate) === plate && vehicle.resident_id) {
            matchedResidentIds.add(vehicle.resident_id);
          }
        }
      } catch { /* segue */ }
      if (matchedResidentIds.size > 1) {
        return { allow: false, reason: 'Placa ambígua no cadastro', source: 'db', credential_type: 'plate', plate };
      }
      if (matchedResidentIds.size === 1) {
        try {
          resident = db.prepare(`SELECT id, name, apartment, contract_type, contract_end_date, person_type, vehicle_plate
            FROM residents WHERE id = ?`).get([...matchedResidentIds][0]) || null;
        } catch { /* segue */ }
      }

      if (resident) {
        const found = {
          allow: true,
          reason: 'Veículo de morador autorizado',
          source: 'db',
          credential_type: 'plate',
          plate,
          resident: resident.name,
          resident_name: resident.name,
          resident_id: resident.id,
          resolved_user_id: hardwareIdFor(resident.id),
          person_type: resident.person_type || 'morador',
          apartment: resident.apartment || null,
        };
        if (resident.contract_end_date) {
          const today = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
          if (resident.contract_end_date < today) {
            return { ...found, allow: false, reason: 'Contrato vencido' };
          }
        }
        if (resident.person_type && resident.person_type !== 'morador') {
          return { ...found, reason: 'Acesso autorizado - colaborador ativo' };
        }
        return found;
      }

      // 3) Veículo de visita / prestador em access_entries
      let entries = [];
      try {
        entries = db.prepare(`SELECT * FROM access_entries
          WHERE visitor_type IN ('visitor', 'service_provider', 'delivery')
            AND vehicle_plate IS NOT NULL AND trim(vehicle_plate) != ''
          ORDER BY entry_time DESC`).all();
      } catch { entries = []; }
      const plateEntries = entries.filter((entry) => normalizePlate(entry.vehicle_plate) === plate);
      const active = plateEntries.find((entry) => !entry.exit_time);

      if (active) {
        const subjectKey = plateSubjectKey(plate);
        const subject = {
          subjectKey,
          entryId: active.id || null,
          name: active.visitor_name,
          document: active.visitor_document,
          visitorType: active.visitor_type,
          photoUrl: active.photo_url || null,
          source: 'plate',
        };
        const base = {
          resident: active.visitor_name,
          resident_name: active.visitor_name,
          resolved_user_id: active.visitor_document ? hardwareIdFor(`sp-${active.visitor_document}`) : 0,
          visitor_subject: subject,
          credential_type: 'plate',
          plate,
        };

        if (isBlockedVisitor({ document: active.visitor_document, name: active.visitor_name })) {
          return { ...base, allow: false, reason: 'Pessoa bloqueada', source: 'db', visitor_action: 'blocked' };
        }

        if (active.entry_scan_at) {
          const scanAge = Date.now() - new Date(active.entry_scan_at).getTime();
          if (Number.isFinite(scanAge) && scanAge >= 0 && scanAge < FACIAL_SCAN_DEBOUNCE_MS) {
            return { ...base, allow: false, reason: 'Leitura duplicada - aguarde', source: 'db', visitor_action: 'duplicate', visitor_entry_id: active.id };
          }
          return { ...base, allow: true, reason: 'Saída registrada', source: 'db', visitor_action: 'exit', visitor_entry_id: active.id };
        }

        // Visita pré-cadastrada ainda NÃO confirmada pela portaria: gera pedido
        // de liberação (a portaria escolhe o morador de destino e abre o portão).
        const release = createPendingRelease({
          deviceId,
          subjectKey,
          visitorName: active.visitor_name || 'Visitante',
          visitorDocument: active.visitor_document || null,
          visitorType: active.visitor_type || 'visitor',
          template: active,
          photoTemplate: active,
          subject,
        });
        if (release.status === 'denied') {
          return { ...base, allow: false, reason: 'Liberação negada recentemente', source: 'db', visitor_action: 'denied' };
        }
        return { ...base, allow: false, reason: 'Aguardando liberação da portaria', source: 'db', visitor_action: 'pending', release_request_id: release.id };
      }

      return { allow: false, reason: 'Placa não cadastrada no PortalGuard', source: 'db', credential_type: 'plate', plate, unknown_plate: true };
    })();

    const timeout = new Promise((resolve) =>
      setTimeout(
        () => resolve(
          ACCESS_FAIL_OPEN
            ? { allow: true, reason: 'Timeout - liberação de emergência', source: 'fallback', credential_type: 'plate' }
            : { allow: false, reason: 'Motor indisponível (timeout)', source: 'fallback', credential_type: 'plate' },
        ),
        DECISION_TIMEOUT_MS,
      )
    );
    try {
      return await Promise.race([work, timeout]);
    } catch (e) {
      console.error('Plate decision error:', e);
      return ACCESS_FAIL_OPEN
        ? { allow: true, reason: 'Erro - liberação de emergência', source: 'fallback', credential_type: 'plate' }
        : { allow: false, reason: 'Erro no motor de decisão', source: 'fallback', credential_type: 'plate' };
    }
  };

  return {
    evaluateAccess,
    evaluatePlateAccess,
    decideVisitorAccess,
    closeVisitorEntry,
    recordCollaboratorAccess,
    isBlockedVisitor,
    loadVisitorEntries,
    findVisitorSubject,
  };
}
