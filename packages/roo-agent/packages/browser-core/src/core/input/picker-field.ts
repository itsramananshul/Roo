import type { ProtocolApi } from '@roo/cdp-protocol/protocol-api'
import { assertTakesText } from './fill-target'
import { ensureInputFocus } from './focus'
import { callOnElement } from './geometry'

/**
 * Inputs whose value is not typed text: sliders, colours, dates and times.
 *
 * Keys do not work on them as `fill` needs. A slider ignores digits and stays
 * where the click landed; a date input sends every digit to the part that has
 * focus, so a whole "2026-03-04T14:30" ends up scrambled across them. The value
 * is set through the native setter instead, which frameworks notice too.
 *
 * `this` is the input, or one part (day, hour...) of a date or time input:
 * snapshots give refs to the parts. A part given a complete date sets the whole
 * input; given its own share ("14") it is typed into like any field.
 */
const PICKER_OF_FN = `function pickerOf(el){
  var part=el.localName!=='input';
  var field=part?(el.getRootNode&&el.getRootNode().host):el;
  var formats={date:'YYYY-MM-DD',month:'YYYY-MM',week:'YYYY-Www',time:'HH:MM (24-hour)','datetime-local':'YYYY-MM-DDTHH:MM',color:'#rrggbb',range:'a number'};
  if(!field||field.localName!=='input'||!formats[field.type]) return null;
  return {field:field,part:part,format:formats[field.type]};
}`

/** 'set' when the value can be set as a whole, a reason when it cannot, else null. */
const CHECK_PICKER_FN = `function(value){
  ${PICKER_OF_FN}
  var picker=pickerOf(this);
  if(!picker) return null;
  var type=picker.field.type,ok=value==='';
  if(!ok&&type==='color') ok=/^#[0-9a-f]{6}$/i.test(value);
  else if(!ok&&type==='range') ok=value.trim()!==''&&isFinite(Number(value));
  else if(!ok){
    var probe=picker.field.ownerDocument.createElement('input');
    probe.type=type;probe.value=value;ok=probe.value!=='';
  }
  if(picker.part&&(value===''||!ok)) return null;
  if(!ok) return 'a '+type+' field takes '+picker.format+', so "'+value.slice(0,60)+'" was not entered.';
  picker.field.focus();
  return 'set';
}`

const SET_PICKER_FN = `function(value){
  ${PICKER_OF_FN}
  var field=pickerOf(this).field,view=field.ownerDocument.defaultView;
  Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype,'value').set.call(field,value);
  field.dispatchEvent(new view.Event('input',{bubbles:true}));
  field.dispatchEvent(new view.Event('change',{bubbles:true}));
}`

/** Sets a slider, colour, date or time field; false when this is no such field. */
export async function setPickerValue(
  session: ProtocolApi,
  backendNodeId: number,
  value: string,
): Promise<boolean> {
  await ensureInputFocus(session)
  const check = await callOnElement(session, backendNodeId, CHECK_PICKER_FN, [
    value,
  ])
  if (typeof check !== 'string') return false
  if (check !== 'set') throw new Error(check)
  await assertTakesText(session, backendNodeId)
  await callOnElement(session, backendNodeId, SET_PICKER_FN, [value])
  return true
}
