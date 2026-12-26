export class OpError extends Error {
    code;
    status;
    constructor(message, code, status = 500){
        super(message);
        this.name = 'OpError';
        this.code = code;
        this.status = status;
    }
}
export function errorMessage(error) {
    if (error instanceof Error) return error.message;
    return String(error);
}
export function errorCode(error) {
    return error instanceof OpError ? error.code : 'internal_error';
}
export function errorPayload(error) {
    return {
        error: errorMessage(error),
        code: errorCode(error)
    };
}


//# sourceURL=errors.ts