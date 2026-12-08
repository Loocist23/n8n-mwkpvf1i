import type { FastifyReply } from 'fastify';

export type ErrorCode =
  | 'INVALID_BODY'
  | 'INVALID_REQUEST'
  | 'INVALID_SIGNATURE'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'PLAN_LIMIT'
  | 'ALREADY_EXISTS'
  | 'NOT_FOUND'
  | 'NOT_RETRYABLE'
  | 'RETRY_LIMIT'
  | 'INTERNAL';

const MESSAGES: Record<ErrorCode, string> = {
  INVALID_BODY: 'Le nom du dépôt est absent ou mal formé (format attendu : owner/repo).',
  INVALID_REQUEST: 'Requête invalide.',
  INVALID_SIGNATURE: 'Signature du webhook invalide.',
  UNAUTHENTICATED: 'Authentification requise.',
  FORBIDDEN: "Vous n'avez pas les droits pour effectuer cette action.",
  PLAN_LIMIT: 'La limite de dépôts de votre offre est atteinte.',
  ALREADY_EXISTS: 'Ce dépôt est déjà surveillé.',
  NOT_FOUND: 'Ressource introuvable.',
  NOT_RETRYABLE: "Cette analyse n'a pas échoué.",
  RETRY_LIMIT: 'Le nombre maximal de tentatives est atteint pour cet événement.',
  INTERNAL: 'Une erreur interne est survenue.',
};

export function fail(reply: FastifyReply, status: number, code: ErrorCode, message?: string) {
  return reply.code(status).send({ code, message: message ?? MESSAGES[code] });
}
