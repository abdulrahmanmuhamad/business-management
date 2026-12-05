import { deleteDraft, getDraft, putDraft } from "../../../../../lib/draft-routes";

export async function GET(request: Request) { return getDraft(request); }
export async function PUT(request: Request) { return putDraft(request); }
export async function DELETE(request: Request) { return deleteDraft(request); }
