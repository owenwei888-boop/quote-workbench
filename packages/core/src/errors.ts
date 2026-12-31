export type EngineErrorCode =
  | 'INVALID_FX'
  | 'INVALID_DECIMALS'
  | 'INVALID_QTY'
  | 'INVALID_UNIT_COST'
  | 'INVALID_COST_TIER'
  | 'MISSING_COST'
  | 'NO_COST_TIER'
  | 'INVALID_PRICE_MODE'
  | 'INVALID_MARKUP'
  | 'INVALID_FIXED_ADDON'
  | 'INVALID_MANUAL_PRICE'
  | 'INVALID_CONTAINER_SPEC'
  | 'INVALID_CARTON_SPEC'
  | 'INVALID_PACKAGING_SPEC';

/** 引擎输入不合法时抛出，code 供 UI 定位具体字段。 */
export class EngineError extends Error {
  readonly code: EngineErrorCode;

  constructor(code: EngineErrorCode, message: string) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
  }
}
