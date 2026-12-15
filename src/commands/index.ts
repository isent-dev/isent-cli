import type { Command } from "../command";
import { contactsCreate, contactsDelete, contactsGet, contactsList, eventsSend, templatesGet, templatesList } from "./audience";
import { login, logout, profilesList, profilesUse, whoami } from "./auth";
import { doctor } from "./doctor";
import { domainsAdd, domainsDelete, domainsGet, domainsList, domainsVerify } from "./domains";
import { emailsCancel, emailsGet, emailsList, logsTail } from "./emails";
import { keysCreate, keysDelete, keysList } from "./keys";
import { mcpInstall } from "./mcp";
import { receivedEmailsDownload, receivedEmailsGet, receivedEmailsList } from "./received-emails";
import { emailsSimulate, send } from "./send";
import { webhooksCreate, webhooksDelete, webhooksDeliveries, webhooksList, webhooksListen, webhooksRotate } from "./webhooks";

import { workspaceCall, workspaceLogin, workspaceLogout, workspaceTools } from "./workspace";

/** Every command, in help order. */
export const ALL_COMMANDS: readonly Command[] = [
  login,
  logout,
  whoami,
  profilesList,
  profilesUse,
  send,
  emailsList,
  emailsGet,
  emailsCancel,
  emailsSimulate,
  receivedEmailsList,
  receivedEmailsGet,
  receivedEmailsDownload,
  logsTail,
  domainsAdd,
  domainsVerify,
  domainsList,
  domainsGet,
  domainsDelete,
  keysList,
  keysCreate,
  keysDelete,
  webhooksList,
  webhooksCreate,
  webhooksDelete,
  webhooksRotate,
  webhooksDeliveries,
  webhooksListen,
  templatesList,
  templatesGet,
  contactsList,
  contactsGet,
  contactsCreate,
  contactsDelete,
  eventsSend,
  doctor,
  mcpInstall,
  workspaceLogin,
  workspaceLogout,
  workspaceTools,
  workspaceCall,
];
