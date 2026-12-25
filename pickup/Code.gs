/**
 * PrintTech 3D — API segura de agendamento de retirada.
 * Projeto Apps Script separado: execute como o Gmail oficial da PrintTech 3D.
 * O cliente envia um Firebase ID token; o servidor valida a conta e a propriedade
 * do pedido antes de reservar. Não coloque segredos neste arquivo ou no site.
 */
const PICKUP = Object.freeze({
  PROJECT_ID: "printlab-3d-15611",
  FIREBASE_API_KEY: "AIzaSyCYbtviQhNFA-h5REyIRXeXr5LKGBzUKA",
  FIRESTORE_BASE: "https://firestore.googleapis.com/v1/projects/printlab-3d-15611/databases/(default)/documents",
  TIME_ZONE: "America/Sao_Paulo",
  MAX_DAYS_AHEAD: 45,
  MIN_NOTICE_MINUTES: 120,
  LOCK_WAIT_MS: 20000
});

function doGet() {
  return json_({ok:true,service:"PrintTech 3D Pickup API",version:"1.0.0"});
}

function doPost(e) {
  try {
    const raw = e && e.postData && e.postData.contents ? e.postData.contents : "";
    const body = JSON.parse(raw || "{}");
    const action = String(body.action || "");
    const user = verifyFirebaseUser_(String(body.idToken || ""));
    if (action === "book") return json_(bookPickup_(body, user));
    if (action === "cancel") return json_(cancelPickup_(body, user));
    if (action === "availability") return json_(getAvailability_(body, user));
    throw new Error("Operação de agendamento desconhecida.");
  } catch (error) {
    return json_({ok:false,error:safeError_(error)});
  }
}

function bookPickup_(body, user) {
  const orderId = validDocumentId_(body.orderDocId);
  const date = String(body.date || "");
  const time = String(body.time || "");
  const slotKey = date + "|" + time;
  const lock = LockService.getScriptLock();
  lock.waitLock(PICKUP.LOCK_WAIT_MS);
  try {
    const order = getFirestoreDocument_("orders", orderId);
    assertOrderCanBook_(order, user);
    const store = getFirestoreDocument_("settings", "store") || {};
    const schedule = normalizeSchedule_(store.pickupSchedule);
    validateSlot_(date, time, schedule);

    const booked = Array.isArray(store.pickupBookedSlots) ? store.pickupBookedSlots.map(String) : [];
    const previous = order.pickupAppointment && order.pickupAppointment.status === "agendada"
      ? String(order.pickupAppointment.slotKey || "") : "";

    if (previous === slotKey) {
      return {ok:true,appointment:order.pickupAppointment,alreadyBooked:true,emailSent:false};
    }
    if (booked.indexOf(slotKey) >= 0) throw new Error("Esse horário acabou de ser reservado. Escolha outro.");

    const nextBooked = booked.filter(function (key) { return key !== previous; });
    nextBooked.push(slotKey);

    patchFirestoreDocument_("settings", "store", {
      pickupBookedSlots: nextBooked,
      updatedAt: new Date().toISOString()
    }, ["pickupBookedSlots", "updatedAt"]);

    const appointment = {
      date:date,
      time:time,
      slotKey:slotKey,
      status:"agendada",
      scheduledAt:new Date().toISOString()
    };
    try {
      patchFirestoreDocument_("orders", orderId, {
        pickupAppointment:appointment,
        updatedAt:new Date().toISOString()
      }, ["pickupAppointment", "updatedAt"]);
    } catch (error) {
      patchFirestoreDocument_("settings", "store", {
        pickupBookedSlots:booked,
        updatedAt:new Date().toISOString()
      }, ["pickupBookedSlots", "updatedAt"]);
      throw error;
    }

    const emailSent = sendPickupEmail_(order, user, appointment, "booked");
    return {ok:true,appointment:appointment,emailSent:emailSent};
  } finally {
    lock.releaseLock();
  }
}

function cancelPickup_(body, user) {
  const orderId = validDocumentId_(body.orderDocId);
  const lock = LockService.getScriptLock();
  lock.waitLock(PICKUP.LOCK_WAIT_MS);
  try {
    const order = getFirestoreDocument_("orders", orderId);
    if (!order || order.userId !== user.uid) throw new Error("Pedido não encontrado nesta conta.");
    const current = order.pickupAppointment;
    if (!current || current.status !== "agendada") throw new Error("Este pedido não possui uma retirada agendada.");
    const store = getFirestoreDocument_("settings", "store") || {};
    const booked = Array.isArray(store.pickupBookedSlots) ? store.pickupBookedSlots.map(String) : [];
    const nextBooked = booked.filter(function (key) { return key !== String(current.slotKey || ""); });

    patchFirestoreDocument_("settings", "store", {
      pickupBookedSlots:nextBooked,
      updatedAt:new Date().toISOString()
    }, ["pickupBookedSlots", "updatedAt"]);

    const cancelled = Object.assign({}, current, {
      status:"cancelada",
      cancelledAt:new Date().toISOString()
    });
    try {
      patchFirestoreDocument_("orders", orderId, {
        pickupAppointment:cancelled,
        updatedAt:new Date().toISOString()
      }, ["pickupAppointment", "updatedAt"]);
    } catch (error) {
      patchFirestoreDocument_("settings", "store", {
        pickupBookedSlots:booked,
        updatedAt:new Date().toISOString()
      }, ["pickupBookedSlots", "updatedAt"]);
      throw error;
    }
    const emailSent = sendPickupEmail_(order, user, current, "cancelled");
    return {ok:true,appointment:cancelled,emailSent:emailSent};
  } finally {
    lock.releaseLock();
  }
}

function getAvailability_(body, user) {
  const orderId = validDocumentId_(body.orderDocId);
  const order = getFirestoreDocument_("orders", orderId);
  assertOrderCanBook_(order, user);
  const store = getFirestoreDocument_("settings", "store") || {};
  const schedule = normalizeSchedule_(store.pickupSchedule);
  const date = String(body.date || "");
  const booked = Array.isArray(store.pickupBookedSlots) ? store.pickupBookedSlots.map(String) : [];
  const ownSlot = order.pickupAppointment && order.pickupAppointment.status === "agendada"
    ? String(order.pickupAppointment.slotKey || "") : "";
  return {ok:true,slots:buildSlots_(date,schedule).filter(function (time) {
    const key = date + "|" + time;
    return booked.indexOf(key) < 0 || key === ownSlot;
  })};
}

function assertOrderCanBook_(order, user) {
  if (!order || order.userId !== user.uid) throw new Error("Pedido não encontrado nesta conta.");
  if (order.status !== "pronto_retirada") throw new Error("O agendamento fica disponível somente quando o pedido estiver pronto para retirada.");
  if (order.pickupAppointment && order.pickupAppointment.status === "retirada") {
    throw new Error("Esta encomenda já foi retirada.");
  }
}

function normalizeSchedule_(value) {
  const s = value && typeof value === "object" ? value : {};
  return {
    enabled:s.enabled === true,
    days:Array.isArray(s.days) ? s.days.map(Number).filter(function (d) { return Number.isInteger(d) && d >= 0 && d <= 6; }) : [1,2,3,4,5,6],
    openTime:/^\d{2}:\d{2}$/.test(String(s.openTime || "")) ? String(s.openTime) : "09:00",
    closeTime:/^\d{2}:\d{2}$/.test(String(s.closeTime || "")) ? String(s.closeTime) : "18:00",
    intervalMinutes:[15,30,60,120].indexOf(Number(s.intervalMinutes)) >= 0 ? Number(s.intervalMinutes) : 60,
    blockedDates:Array.isArray(s.blockedDates) ? s.blockedDates.map(String) : []
  };
}

function validateSlot_(date, time, schedule) {
  if (!schedule.enabled) throw new Error("Os agendamentos estão temporariamente indisponíveis.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) throw new Error("Data ou horário inválido.");
  if (schedule.blockedDates.indexOf(date) >= 0) throw new Error("Não há atendimento disponível nesta data.");
  const parts = date.split("-").map(Number);
  const localDate = new Date(parts[0], parts[1]-1, parts[2], 12, 0, 0);
  if (Utilities.formatDate(localDate, PICKUP.TIME_ZONE, "yyyy-MM-dd") !== date) throw new Error("Data inválida.");
  const today = Utilities.formatDate(new Date(), PICKUP.TIME_ZONE, "yyyy-MM-dd");
  const maxDate = new Date();
  maxDate.setDate(maxDate.getDate() + PICKUP.MAX_DAYS_AHEAD);
  const maxString = Utilities.formatDate(maxDate, PICKUP.TIME_ZONE, "yyyy-MM-dd");
  if (date < today || date > maxString) throw new Error("Escolha uma data dentro dos próximos 45 dias.");
  if (schedule.days.indexOf(localDate.getDay()) < 0) throw new Error("A loja não realiza retiradas neste dia da semana.");

  const slots = buildSlots_(date, schedule);
  if (slots.indexOf(time) < 0) throw new Error("Esse horário não faz parte do expediente de retirada.");
  if (date === today) {
    const nowText = Utilities.formatDate(new Date(Date.now() + PICKUP.MIN_NOTICE_MINUTES*60000), PICKUP.TIME_ZONE, "HH:mm");
    if (time < nowText) throw new Error("Para hoje, escolha um horário com pelo menos 2 horas de antecedência.");
  }
}

function buildSlots_(date, schedule) {
  if (!schedule.enabled || schedule.blockedDates.indexOf(date) >= 0) return [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const parts = date.split("-").map(Number);
  const day = new Date(parts[0], parts[1]-1, parts[2], 12, 0, 0).getDay();
  if (schedule.days.indexOf(day) < 0) return [];
  const toMinutes = function (value) { const p=value.split(":").map(Number); return p[0]*60+p[1]; };
  const open = toMinutes(schedule.openTime), close = toMinutes(schedule.closeTime);
  if (close <= open) return [];
  const slots = [];
  for (let minute=open; minute+schedule.intervalMinutes<=close; minute+=schedule.intervalMinutes) {
    const hh=String(Math.floor(minute/60)).padStart(2,"0");
    const mm=String(minute%60).padStart(2,"0");
    const time=hh+":"+mm;
    if (date === Utilities.formatDate(new Date(), PICKUP.TIME_ZONE, "yyyy-MM-dd")) {
      const minimum=Utilities.formatDate(new Date(Date.now()+PICKUP.MIN_NOTICE_MINUTES*60000),PICKUP.TIME_ZONE,"HH:mm");
      if (time < minimum) continue;
    }
    slots.push(time);
  }
  return slots;
}

function sendPickupEmail_(order, user, appointment, mode) {
  const customer = order.customer || {};
  const to = String(customer.email || user.email || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return false;
  const name = String(customer.name || "Cliente").slice(0,100);
  const orderNumber = String(order.orderId || "PrintTech 3D");
  const booked = mode === "booked";
  const subject = booked ? "Retirada agendada — " + orderNumber : "Agendamento cancelado — " + orderNumber;
  const body = booked
    ? "Olá, "+name+"!\n\nSua retirada na PrintTech 3D foi agendada.\nPedido: "+orderNumber+"\nData: "+appointment.date.split("-").reverse().join("/")+"\nHorário: "+appointment.time+"\n\nAguardamos você!\nPrintTech 3D"
    : "Olá, "+name+"!\n\nO agendamento de retirada do pedido "+orderNumber+" foi cancelado.\n\nEntre na Área do Cliente para escolher outro horário.\nPrintTech 3D";
  try {
    MailApp.sendEmail({to:to,subject:subject,name:"PrintTech 3D",body:body});
    return true;
  } catch (error) {
    console.error("Falha ao enviar confirmação de retirada: "+error);
    return false;
  }
}

function verifyFirebaseUser_(idToken) {
  if (!idToken || idToken.length < 100 || idToken.length > 5000) throw new Error("Entre novamente na sua conta.");
  const response = UrlFetchApp.fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key="+encodeURIComponent(PICKUP.FIREBASE_API_KEY),
    {method:"post",contentType:"application/json",payload:JSON.stringify({idToken:idToken}),muteHttpExceptions:true}
  );
  let data={};
  try { data=JSON.parse(response.getContentText() || "{}"); } catch (_) {}
  if (response.getResponseCode() !== 200 || !data.users || !data.users.length) throw new Error("Sua sessão expirou. Entre novamente.");
  return {uid:String(data.users[0].localId),email:String(data.users[0].email || "")};
}

function getFirestoreDocument_(collectionName, documentId) {
  const url=PICKUP.FIRESTORE_BASE+"/"+encodeURIComponent(collectionName)+"/"+encodeURIComponent(documentId);
  const response=UrlFetchApp.fetch(url,{
    method:"get",
    headers:{Authorization:"Bearer "+ScriptApp.getOAuthToken()},
    muteHttpExceptions:true
  });
  if (response.getResponseCode() === 404) return null;
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    throw new Error("Não foi possível consultar o Firestore. Confira o acesso Cloud Datastore User da conta do Apps Script.");
  }
  const doc=JSON.parse(response.getContentText() || "{}");
  return decodeFields_(doc.fields || {});
}

function patchFirestoreDocument_(collectionName, documentId, data, fieldPaths) {
  const query=fieldPaths.map(function (field) { return "updateMask.fieldPaths="+encodeURIComponent(field); }).join("&");
  const url=PICKUP.FIRESTORE_BASE+"/"+encodeURIComponent(collectionName)+"/"+encodeURIComponent(documentId)+"?"+query;
  const fields={};
  Object.keys(data).forEach(function (key) { fields[key]=encodeValue_(data[key]); });
  const response=UrlFetchApp.fetch(url,{
    method:"patch",
    contentType:"application/json",
    headers:{Authorization:"Bearer "+ScriptApp.getOAuthToken()},
    payload:JSON.stringify({fields:fields}),
    muteHttpExceptions:true
  });
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    console.error("Firestore PATCH "+collectionName+"/"+documentId+" HTTP "+response.getResponseCode()+": "+response.getContentText().slice(0,700));
    throw new Error("Não foi possível salvar o agendamento no Firestore.");
  }
}

function decodeFields_(fields) {
  const result={};
  Object.keys(fields).forEach(function (key) { result[key]=decodeValue_(fields[key]); });
  return result;
}
function decodeValue_(value) {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("timestampValue" in value) return value.timestampValue;
  if ("mapValue" in value) return decodeFields_((value.mapValue && value.mapValue.fields) || {});
  if ("arrayValue" in value) return ((value.arrayValue && value.arrayValue.values) || []).map(decodeValue_);
  return null;
}
function encodeValue_(value) {
  if (value === null) return {nullValue:null};
  if (value instanceof Date) return {timestampValue:value.toISOString()};
  if (typeof value === "string") return {stringValue:value};
  if (typeof value === "boolean") return {booleanValue:value};
  if (typeof value === "number") return Number.isInteger(value) ? {integerValue:String(value)} : {doubleValue:value};
  if (Array.isArray(value)) return {arrayValue:{values:value.map(encodeValue_)}};
  if (typeof value === "object") return {mapValue:{fields:encodeObject_(value)}};
  return {nullValue:null};
}
function encodeObject_(object) {
  const fields={};
  Object.keys(object).forEach(function (key) { if (object[key] !== undefined) fields[key]=encodeValue_(object[key]); });
  return fields;
}
function validDocumentId_(value) {
  const id=String(value || "").trim();
  if (!id || id.length > 128 || /[\/?#]/.test(id)) throw new Error("Identificador de pedido inválido.");
  return id;
}
function safeError_(error) {
  return String(error && error.message ? error.message : error || "Erro inesperado.").replace(/[\r\n]+/g," ").slice(0,300);
}
function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

/** Execute manualmente uma vez para conceder o acesso de leitura ao Firestore. */
function authorizePickupApi() {
  const store=getFirestoreDocument_("settings","store");
  Logger.log("Acesso ao Firestore confirmado. Configurações de retirada: "+Boolean(store && store.pickupSchedule));
  return true;
}
