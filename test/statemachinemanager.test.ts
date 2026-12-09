import {StateMachineHttpError, StateMachineManager} from '../lib/clients/statemachinemanager';

describe('StateMachineManager request shape', () => {
  const appConfig = {getEndpoint: () => 'http://localhost:6336'};
  const tokenGetter = {getToken: jest.fn(() => 'test-token')};

  test('starts object tracking and returns status/body details', async () => {
    const axios = jest.fn().mockResolvedValue({status: 200, data: {ok: true}, headers: {server: 'daptin'}});
    const stateMachineManager = new StateMachineManager(appConfig as any, tokenGetter, axios as any);

    await expect(stateMachineManager.start('smd-ref', {
      typeName: 'ticket',
      referenceId: 'ticket-ref'
    })).resolves.toEqual({
      status: 200,
      data: {ok: true},
      headers: {server: 'daptin'}
    });

    expect(axios).toHaveBeenCalledWith({
      url: 'http://localhost:6336/track/start/smd-ref',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-token'
      },
      data: {
        typeName: 'ticket',
        referenceId: 'ticket-ref'
      }
    });
  });

  test('preserves transition error status and body', async () => {
    const axios = jest.fn().mockRejectedValue({
      response: {status: 400, data: {error: 'invalid transition'}, headers: {}}
    });
    const stateMachineManager = new StateMachineManager(appConfig as any, tokenGetter, axios as any);

    await expect(stateMachineManager.event('ticket', 'state-ref', 'close')).rejects.toMatchObject({
      status: 400,
      data: {error: 'invalid transition'},
      headers: {}
    });
  });

  test('looks up state instances using the object and definition references', async () => {
    const appConfig = {getEndpoint: () => 'http://localhost:6336'};
    const tokenGetter = {getToken: () => null};
    const data = {data: [{type: 'ticket_state', id: 'state-ref', attributes: {current_state: 'pending'}}]};
    const axios = jest.fn().mockResolvedValue({data});
    const manager = new StateMachineManager(appConfig as any, tokenGetter, axios as any);

    await expect(manager.getForObject('ticket', 'ticket-ref', 'definition-ref')).resolves.toBe(data);
    expect(axios).toHaveBeenCalledWith(expect.objectContaining({
      url: 'http://localhost:6336/api/ticket_state',
      method: 'GET',
      params: {query: JSON.stringify([
        {column: 'is_state_of_ticket', operator: 'is', value: 'ticket-ref'},
        {column: 'ticket_smd', operator: 'is', value: 'definition-ref'}
      ])}
    }));
    axios.mockRejectedValueOnce({response: {status: 403, data: '', headers: {}}});
    await expect(manager.getForObject('ticket', 'ticket-ref')).rejects.toBeInstanceOf(StateMachineHttpError);
  });
});
