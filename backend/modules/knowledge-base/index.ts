export { createKnowledgeBaseRouter } from './router';
export {
  KnowledgeBaseService,
  KnowledgeBaseError,
  configureKnowledgeBase,
  getKnowledgeBase,
  knowledgeBaseRoot,
  type NoteView,
  type ProfileSource,
} from './service';
export { FsKnowledgeStore, normalizeNotePath, type KnowledgeStore, type NoteEntry } from './storage';
export { NOTE_TYPES, TEMPLATE_VERSION, BUSINESS_PROFILE_PATH } from './templates';
