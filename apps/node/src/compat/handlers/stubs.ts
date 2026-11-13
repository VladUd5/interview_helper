import * as grpc from '@grpc/grpc-js';
import { grpcError } from '../errors.js';
import type { Handlers } from '../server.js';

const UNAVAILABLE = 'В этой версии недоступно';

function unary(reply: object): grpc.UntypedHandleCall {
  return ((_call: unknown, cb: grpc.sendUnaryData<object>) => cb(null, reply)) as grpc.UntypedHandleCall;
}

export const stubHandlers: Handlers = {
  listSessions: unary({ sessions: [], total: 0 }),
  setAiCheckboxesEnabled: unary({ success: true, aiCheckboxesEnabled: false }),
  getTrackerStages: unary({ stages: [] }),
  analyzeTrackerProgress: unary({ matchedQuestionIds: [] }),
  getSessionProgress: unary({ questions: [] }),
  markTrackerQuestion: unary({}),
  analyzeClientPortrait: unary({ content: '', sourceMessageCount: 0 }),
  getClientPortrait: unary({ content: '', sourceMessageCount: 0 }),
  executeCode: unary({ status: 'error', error: UNAVAILABLE }),
  uploadFile: ((_call: unknown, cb: grpc.sendUnaryData<object>) =>
    cb(grpcError(grpc.status.UNIMPLEMENTED, UNAVAILABLE))) as grpc.UntypedHandleCall,
  synthesizeText: ((call: grpc.ServerWritableStream<unknown, unknown>) =>
    call.emit('error', grpcError(grpc.status.UNIMPLEMENTED, UNAVAILABLE))) as grpc.UntypedHandleCall,
};
