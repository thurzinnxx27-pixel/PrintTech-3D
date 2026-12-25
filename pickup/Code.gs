/**
 * PrintTech 3D — API segura de agendamento de retirada.
 * Projeto Apps Script separado: execute como o Gmail oficial da PrintTech 3D.
 * O cliente envia um Firebase ID token; o servidor valida a conta e a propriedade
 * do pedido antes de reservar. Não coloque segredos neste arquivo ou no site.
 */
const PICKUP = Object.freeze({
  PROJECT_ID: "printlab-3d-15611",
  FIREBASE_API_KEY: "AIzaSyCYbtviQhNFA-h5REyIRNeoXr5LKGBzUKA",
  FIRESTORE_BASE: "https://firestore.googleapis.com/v1/projects/printlab-3d-15611/databases/(default)/documents",
  TIME_ZONE: "America/Sao_Paulo",
  MAX_DAYS_AHEAD: 45,
  MIN_NOTICE_MINUTES: 120,
  LOCK_WAIT_MS: 20000
});

function doGet(e) {
  const params=(e&&e.parameter)||{};
  if (!params.payload) return json_({ok:true,service:"PrintTech 3D Pickup API",version:"1.1.0"});
  let body={};
  try { body=JSON.parse(String(params.payload||"{}")); }
  catch (_) { return json_({ok:false,error:"Não foi possível interpretar a solicitação."}); }
  const response=handlePickupRequest_(body);
  const callback=String(params.callback||"");
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(callback)) return json_(response);
  return ContentService.createTextOutput(callback+"("+JSON.stringify(response)+");")
    .setMimeType(ContentService.MimeType.JAVASCRIPT);
}

function doPost(e) {
  const params=(e&&e.parameter)||{};
  const raw=String(e&&e.postData&&e.postData.contents||"");
  let body=params;
  try { if (/^\s*\{/.test(raw)) body=JSON.parse(raw); }
  catch (_) { return json_({ok:false,error:"Não foi possível interpretar a solicitação."}); }
  const requestId=String(body.requestId||"");
  const response=handlePickupRequest_(body);
  if(requestId){
    const message=response.ok
      ? {channel:"PRINTTECH_PICKUP",requestId:requestId,ok:true,data:response}
      : {channel:"PRINTTECH_PICKUP",requestId:requestId,ok:false,error:response.error};
    return postMessageResponse_(message);
  }
  return json_(response);
}

function handlePickupRequest_(body) {
  try {
    const action=String(body.action||"");
    const user=verifyFirebaseUser_(String(body.idToken||""));
    let result;
    if(action==="book")result=bookPickup_(body,user);
    else if(action==="cancel")result=cancelPickup_(body,user);
    else if(action==="availability")result=getAvailability_(body,user);
    else if(action==="adminConfirm")result=adminConfirmPickup_(body,user);
    else if(action==="adminLookupQr")result=adminLookupPickupQr_(body,user);
    else if(action==="adminLookupCode")result=adminLookupPickupCode_(body,user);
    else if(action==="adminLookupBagCode")result=adminLookupBagCode_(body,user);
    else if(action==="adminCancel")result=adminCancelPickup_(body,user);
    else if(action==="adminComplete")result=adminCompletePickup_(body,user);
    else throw new Error("Operação de agendamento desconhecida.");
    return Object.assign({ok:true},result||{});
  } catch(error) {
    return {ok:false,error:safeError_(error)};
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
    const current = order.pickupAppointment || {};
    const previous = isActiveAppointment_(current) ? String(current.slotKey || "") : "";
    if (previous === slotKey) return {appointment:current,alreadyBooked:true,emailSent:false};
    if (booked.indexOf(slotKey) >= 0) throw new Error("Esse horário acabou de ser reservado. Escolha outro.");
    const nextBooked = booked.filter(function (key) { return key !== previous; });
    nextBooked.push(slotKey);
    patchFirestoreDocument_("settings", "store", {pickupBookedSlots:nextBooked,updatedAt:new Date().toISOString()}, ["pickupBookedSlots","updatedAt"]);
    const appointment = {date:date,time:time,slotKey:slotKey,status:"pendente_confirmacao",scheduledAt:new Date().toISOString()};
    try {
      patchFirestoreDocument_("orders", orderId, {pickupAppointment:appointment,updatedAt:new Date().toISOString()}, ["pickupAppointment","updatedAt"]);
    } catch (error) {
      patchFirestoreDocument_("settings", "store", {pickupBookedSlots:booked,updatedAt:new Date().toISOString()}, ["pickupBookedSlots","updatedAt"]);
      throw error;
    }
    const emailSent = sendPickupEmail_(order, user, appointment, "booked");
    return {appointment:appointment,emailSent:emailSent};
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
    if (!isActiveAppointment_(current)) throw new Error("Este pedido não possui uma retirada ativa.");
    releasePickupSlot_(current);
    const cancelled = Object.assign({}, current, {status:"cancelada",cancelledAt:new Date().toISOString(),cancelledBy:"cliente"});
    try {
      patchFirestoreDocument_("orders", orderId, {pickupAppointment:cancelled,updatedAt:new Date().toISOString()}, ["pickupAppointment","updatedAt"]);
    } catch (error) {
      restorePickupSlot_(current);
      throw error;
    }
    const emailSent = sendPickupEmail_(order, user, cancelled, "cancelled");
    return {appointment:cancelled,emailSent:emailSent};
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
  const own = order.pickupAppointment || {};
  const ownSlot = isActiveAppointment_(own) ? String(own.slotKey || "") : "";
  return {slots:buildSlots_(date,schedule).filter(function (time) {
    const key = date + "|" + time;
    return booked.indexOf(key) < 0 || key === ownSlot;
  })};
}
function assertOrderCanBook_(order, user) {
  if (!order || order.userId !== user.uid) throw new Error("Pedido não encontrado nesta conta.");
  if (order.status !== "pronto_retirada") throw new Error("O agendamento fica disponível somente quando o pedido estiver pronto para retirada.");
  if (order.pickupAppointment && order.pickupAppointment.status === "retirada") throw new Error("Esta encomenda já foi retirada.");
}
function isActiveAppointment_(appointment) {
  return !!appointment && ["pendente_confirmacao","confirmada","agendada"].indexOf(String(appointment.status || "")) >= 0;
}
function releasePickupSlot_(appointment) {
  const store = getFirestoreDocument_("settings", "store") || {};
  const booked = Array.isArray(store.pickupBookedSlots) ? store.pickupBookedSlots.map(String) : [];
  const next = booked.filter(function (key) { return key !== String(appointment.slotKey || ""); });
  patchFirestoreDocument_("settings", "store", {pickupBookedSlots:next,updatedAt:new Date().toISOString()}, ["pickupBookedSlots","updatedAt"]);
}
function restorePickupSlot_(appointment) {
  const store = getFirestoreDocument_("settings", "store") || {};
  const booked = Array.isArray(store.pickupBookedSlots) ? store.pickupBookedSlots.map(String) : [];
  const key = String(appointment.slotKey || "");
  if (key && booked.indexOf(key) < 0) booked.push(key);
  patchFirestoreDocument_("settings", "store", {pickupBookedSlots:booked,updatedAt:new Date().toISOString()}, ["pickupBookedSlots","updatedAt"]);
}
function assertAdmin_(user) {
  const admin = getFirestoreDocument_("admins", user.uid);
  if (!admin || admin.active !== true) throw new Error("Acesso administrativo não autorizado.");
}
function normalizeSchedule_(value) {
  const s = value && typeof value === "object" ? value : {};
  const validTime = function (v, fallback) {
    const value = String(v || "");
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
  };
  return {
    enabled:s.enabled === true,
    days:Array.isArray(s.days) ? s.days.map(Number).filter(function (d) { return Number.isInteger(d) && d >= 0 && d <= 6; }) : [1,2,3,4,5,6],
    openTime:validTime(s.openTime,"09:00"),
    closeTime:validTime(s.closeTime,"18:00"),
    intervalMinutes:[15,30,60,120].indexOf(Number(s.intervalMinutes)) >= 0 ? Number(s.intervalMinutes) : 60,
    blockedDates:Array.isArray(s.blockedDates) ? s.blockedDates.map(String).filter(function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); }).slice(0,120) : []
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
  let subject, body;
  if (mode === "confirmed") {
    subject = "Retirada confirmada — " + orderNumber;
    body = "Olá, "+name+"!\n\nSua retirada na PrintTech 3D foi confirmada. 🎉\nPedido: "+orderNumber+"\nData: "+appointment.date.split("-").reverse().join("/")+"\nHorário: "+appointment.time+"\nCódigo de retirada: "+(appointment.pickupCode || "Consulte sua Área do Cliente")+"\n\nNa hora de retirar, mostre o QR Code da Área do Cliente ou informe o código acima.\n\nAté lá! 💚";
  } else if (mode === "cancelled") {
    subject = "Agendamento cancelado — " + orderNumber;
    body = "Olá, "+name+"!\n\nO agendamento de retirada do pedido "+orderNumber+" foi cancelado.\n\nEntre na Área do Cliente para escolher outro horário.\nPrintTech 3D";
  } else if (mode === "completed") {
    subject = "Retirada concluída — " + orderNumber;
    body = "Olá, "+name+"!\n\nRegistramos a retirada do pedido "+orderNumber+". Obrigado por comprar na PrintTech 3D!\n\nPrintTech 3D";
  } else {
    subject = "Solicitação de retirada recebida — " + orderNumber;
    body = "Olá, "+name+"!\n\nRecebemos sua solicitação de retirada na PrintTech 3D. O horário ficará reservado enquanto aguardamos a confirmação da loja.\nPedido: "+orderNumber+"\nData solicitada: "+appointment.date.split("-").reverse().join("/")+"\nHorário: "+appointment.time+"\n\nVocê receberá outro e-mail quando a loja confirmar.\nPrintTech 3D";
  }
  try {
    MailApp.sendEmail({to:to,subject:subject,name:"PrintTech 3D",body:body});
    return true;
  } catch (error) {
    console.error("Falha ao enviar e-mail de retirada: "+error);
    return false;
  }
}
function adminConfirmPickup_(body, user) {
  assertAdmin_(user);
  const orderId = validDocumentId_(body.orderDocId);
  const lock = LockService.getScriptLock();
  lock.waitLock(PICKUP.LOCK_WAIT_MS);
  try {
    const order = getFirestoreDocument_("orders", orderId);
    if (!order || order.status !== "pronto_retirada") throw new Error("Pedido não está pronto para retirada.");
    const current = order.pickupAppointment;
    if (!isActiveAppointment_(current)) throw new Error("Não existe um horário ativo para confirmar.");

    if (current.status === "confirmada" && current.qrToken && current.pickupCode && current.bagCode) {
      return {appointment:current,alreadyConfirmed:true,emailSent:false};
    }

    const confirmed = Object.assign({}, current, {
      status:"confirmada",
      confirmedAt:current.confirmedAt || new Date().toISOString(),
      qrToken:generatePickupQrToken_(),
      pickupCode:generatePickupCode_(),
      bagCode:generatePickupCode_()
    });
    patchFirestoreDocument_("orders", orderId, {
      pickupAppointment:confirmed,
      updatedAt:new Date().toISOString()
    }, ["pickupAppointment","updatedAt"]);

    const emailSent = sendPickupEmail_(order, {email:(order.customer||{}).email || ""}, confirmed, "confirmed");
    return {appointment:confirmed,emailSent:emailSent};
  } finally {
    lock.releaseLock();
  }
}

function generatePickupQrToken_() {
  return Utilities.getUuid().replace(/-/g,"") + Utilities.getUuid().replace(/-/g,"");
}

function generatePickupCode_() {
  return Utilities.getUuid().replace(/-/g,"").slice(0,8).toUpperCase();
}

function adminLookupPickupQr_(body, user) {
  assertAdmin_(user);
  const raw = String(body.qrData || "").trim();
  const match = raw.match(/^PRINTTECH3D\|PICKUP\|([^|]+)\|([a-f0-9]{64})$/i);
  if (!match) throw new Error("Este QR Code não é um código de retirada válido da PrintTech 3D.");
  const orderId = validDocumentId_(match[1]);
  const token = match[2].toLowerCase();
  const order = getFirestoreDocument_("orders", orderId);
  const appointment = order && order.pickupAppointment;
  if (!order || !appointment) throw new Error("Não encontramos o pedido deste QR Code.");
  if (appointment.status === "retirada" || order.status === "concluido") {
    throw new Error("Esta retirada já foi registrada. O QR Code não pode ser usado novamente.");
  }
  if (appointment.status !== "confirmada" || !appointment.qrToken || String(appointment.qrToken).toLowerCase() !== token) {
    throw new Error("QR Code inválido, cancelado ou ainda não confirmado.");
  }
  return buildPickupLookupResult_(order, orderId, true);
}

function adminLookupPickupCode_(body, user) {
  assertAdmin_(user);
  const code = String(body.pickupCode || "").trim().toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(code)) throw new Error("Digite o código de retirada de 8 caracteres informado ao cliente.");
  const order = findOrderByPickupCode_(code, "pickupCode");
  if (!order) throw new Error("Não encontramos uma encomenda com esse código de retirada.");
  const appointment = order.pickupAppointment || {};
  if (appointment.status === "retirada" || order.status === "concluido") throw new Error("Esta retirada já foi registrada. O código não pode ser usado novamente.");
  if (appointment.status !== "confirmada" || !appointment.qrToken) throw new Error("Este agendamento ainda não foi confirmado ou não possui um código ativo.");
  return buildPickupLookupResult_(order, order.id, true);
}

function adminLookupBagCode_(body, user) {
  assertAdmin_(user);
  const code = String(body.bagCode || "").trim().toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(code)) throw new Error("Código da sacola inválido.");
  const order = findOrderByPickupCode_(code, "bagCode");
  if (!order) throw new Error("Não encontramos uma encomenda com esse código de sacola.");
  const expectedOrderId = validDocumentId_(body.expectedOrderDocId);
  if (String(order.id) !== String(expectedOrderId)) throw new Error("Esta sacola não pertence ao pedido apresentado pelo cliente. Confira a etiqueta.");
  const appointment = order.pickupAppointment || {};
  if (appointment.status === "retirada" || order.status === "concluido") throw new Error("Esta encomenda já foi retirada.");
  if (appointment.status !== "confirmada" || !appointment.qrToken) throw new Error("Este agendamento ainda não está confirmado.");
  return buildPickupLookupResult_(order, order.id, false);
}
function findOrderByPickupCode_(code, codeField) {
  const allowedFields = ["pickupCode","bagCode"];
  if (allowedFields.indexOf(codeField) < 0) throw new Error("Tipo de código inválido.");
  const payload = {
    structuredQuery:{
      from:[{collectionId:"orders"}],
      where:{
        fieldFilter:{
          field:{fieldPath:"pickupAppointment." + codeField},
          op:"EQUAL",
          value:{stringValue:code}
        }
      },
      limit:2
    }
  };
  const response = UrlFetchApp.fetch(PICKUP.FIRESTORE_BASE + ":runQuery", {
    method:"post",
    contentType:"application/json",
    headers:{Authorization:"Bearer " + ScriptApp.getOAuthToken()},
    payload:JSON.stringify(payload),
    muteHttpExceptions:true
  });
  if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
    console.error("Firestore runQuery falhou: " + response.getResponseCode() + " " + response.getContentText().slice(0,500));
    throw new Error("Não foi possível consultar o código informado no Firestore.");
  }
  const rows = JSON.parse(response.getContentText() || "[]");
  const docs = rows.filter(function(row){return row && row.document;});
  if (docs.length > 1) throw new Error("Código duplicado na base. Entre em contato com o suporte técnico.");
  if (!docs.length) return null;
  const doc = docs[0].document;
  const id = String(doc.name || "").split("/").pop();
  return Object.assign({id:id}, decodeFields_(doc.fields || {}));
}
function buildPickupLookupResult_(order, orderId, customerQrVerified) {
  const appointment = order.pickupAppointment || {};
  return {
    orderDocId:orderId,
    orderNumber:String(order.orderId || orderId),
    customerName:String((order.customer||{}).name || "Cliente"),
    customerPhone:String((order.customer||{}).phone || ""),
    customerEmail:String((order.customer||{}).email || ""),
    date:String(appointment.date || ""),
    time:String(appointment.time || ""),
    pickupCode:String(appointment.pickupCode || ""),
    bagCode:String(appointment.bagCode || ""),
    qrToken:String(appointment.qrToken || ""),
    items:Array.isArray(order.items) ? order.items.map(function(item){
      return {
        name:String(item.name || "Produto"),
        quantity:Number(item.qty || item.quantity || 1),
        color:String(item.color || "")
      };
    }) : [],
    customerQrVerified:customerQrVerified === true
  };
}
function adminCancelPickup_(body, user) {
  assertAdmin_(user);
  const orderId = validDocumentId_(body.orderDocId);
  const lock = LockService.getScriptLock();
  lock.waitLock(PICKUP.LOCK_WAIT_MS);
  try {
    const order = getFirestoreDocument_("orders", orderId);
    const current = order && order.pickupAppointment;
    if (!order || !isActiveAppointment_(current)) throw new Error("Não existe um agendamento ativo para cancelar.");
    releasePickupSlot_(current);
    const cancelled = Object.assign({}, current, {status:"cancelada",cancelledAt:new Date().toISOString(),cancelledBy:"loja"});
    try {
      patchFirestoreDocument_("orders", orderId, {pickupAppointment:cancelled,updatedAt:new Date().toISOString()}, ["pickupAppointment","updatedAt"]);
    } catch (error) {
      restorePickupSlot_(current);
      throw error;
    }
    const emailSent = sendPickupEmail_(order, {email:(order.customer||{}).email || ""}, cancelled, "cancelled");
    return {appointment:cancelled,emailSent:emailSent};
  } finally {
    lock.releaseLock();
  }
}
function adminCompletePickup_(body, user) {
  assertAdmin_(user);
  const orderId = validDocumentId_(body.orderDocId);
  const suppliedToken = String(body.qrToken || "").toLowerCase();
  const suppliedBagCode = String(body.bagCode || "").trim().toUpperCase();
  const lock = LockService.getScriptLock();
  lock.waitLock(PICKUP.LOCK_WAIT_MS);
  try {
    const order = getFirestoreDocument_("orders", orderId);
    const current = order && order.pickupAppointment;
    if (!order || !current) throw new Error("Não encontramos um agendamento para este pedido.");
    if (current.status === "retirada" || order.status === "concluido") {
      throw new Error("Esta retirada já foi registrada. Não é possível reutilizar o QR Code.");
    }
    if (current.status !== "confirmada" || !current.qrToken || !suppliedToken || String(current.qrToken).toLowerCase() !== suppliedToken) {
      throw new Error("Leia o QR Code válido do cliente antes de confirmar a entrega.");
    }
    if (!suppliedBagCode || !current.bagCode || suppliedBagCode !== String(current.bagCode).toUpperCase()) {
      throw new Error("Leia o QR Code da sacola correta antes de confirmar a retirada.");
    }

    releasePickupSlot_(current);
    const completed = Object.assign({}, current, {
      status:"retirada",
      completedAt:new Date().toISOString(),
      qrToken:null
    });
    try {
      patchFirestoreDocument_("orders", orderId, {
        pickupAppointment:completed,
        status:"concluido",
        updatedAt:new Date().toISOString()
      }, ["pickupAppointment","status","updatedAt"]);
    } catch (error) {
      restorePickupSlot_(current);
      throw error;
    }

    const emailSent = sendPickupEmail_(order, {email:(order.customer||{}).email || ""}, completed, "completed");
    return {appointment:completed,emailSent:emailSent};
  } finally {
    lock.releaseLock();
  }
}
function verifyFirebaseUser_(idToken) {
  if (!idToken || idToken.length < 100 || idToken.length > 5000) {
    throw new Error("Sua sessão não foi identificada. Atualize a página e entre novamente.");
  }

  const response = UrlFetchApp.fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(PICKUP.FIREBASE_API_KEY),
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({idToken: idToken}),
      muteHttpExceptions: true
    }
  );

  let data = {};
  try {
    data = JSON.parse(response.getContentText() || "{}");
  } catch (_) {}

  if (response.getResponseCode() !== 200 || !data.users || !data.users.length) {
    const apiError = String(data && data.error && data.error.message || "UNKNOWN_ERROR");
    console.error("Firebase accounts:lookup falhou. HTTP " + response.getResponseCode() + " — " + apiError);

    if (/API_KEY_INVALID|API_KEY_SERVICE_BLOCKED|KEY_EXPIRED/.test(apiError)) {
      throw new Error("A configuração de autenticação do agendamento precisa ser revisada pela loja.");
    }
    if (/INVALID_ID_TOKEN|TOKEN_EXPIRED|USER_NOT_FOUND|USER_DISABLED/.test(apiError)) {
      throw new Error("Sua sessão expirou. Atualize a Área do Cliente e entre novamente.");
    }
    throw new Error("O Firebase não conseguiu validar sua sessão agora. Atualize a página e tente novamente.");
  }

  return {
    uid: String(data.users[0].localId),
    email: String(data.users[0].email || "")
  };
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
  const remaining = MailApp.getRemainingDailyQuota();
  Logger.log("Acesso ao Firestore confirmado. Configurações de retirada: "+Boolean(store && store.pickupSchedule));
  Logger.log("Cota diária de e-mails disponível: "+remaining);
  return true;
}


function postMessageResponse_(message) {
  const json = JSON.stringify(message).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const html = '<!doctype html><html><head><meta charset="utf-8"></head><body><script>(function(){var m=' + json + ';try{window.parent.postMessage(m,"*");}catch(e){}})();</script></body></html>';
  return HtmlService.createHtmlOutput(html).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
