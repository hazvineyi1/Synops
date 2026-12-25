export const MRB_INVITE_HOURS=72;
export const MRB_INVITE_TTL_MS=MRB_INVITE_HOURS*60*60*1000;
type InviteTarget={role:string;status:string;deletedAt?:Date|null;archivedAt?:Date|null};
/** This endpoint reissues first-use invitations, never existing account passwords. */
export function invitationDisposition(actor:string|undefined,target:InviteTarget|null|undefined):number {
  if(!target||!["learner","coach","mrb_admin","mrb_programme_lead"].includes(target.role))return 404;
  if(actor!=="super_admin" && (actor!=="mrb_admin"||!["learner","coach"].includes(target.role)))return 403;
  return target.status==="invited"&&!target.deletedAt&&!target.archivedAt?200:409;
}
