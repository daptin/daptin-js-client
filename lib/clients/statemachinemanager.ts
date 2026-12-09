import {AxiosInstance, AxiosResponse} from "axios";
import AppConfig from "./appconfig";
import {TokenGetter} from "./interface";
import type {DaptinJsonApiListResponse, DaptinJsonApiResource, DaptinQueryFilter} from "../types/jsonapi";

export interface StateMachineStartRequest {
  typeName: string;
  referenceId: string;
}

export interface StateMachineResponse {
  status: number;
  data: any;
  headers: any;
}

export interface StateMachineStateList extends DaptinJsonApiListResponse<{current_state: string}> {
  data: Array<DaptinJsonApiResource<{current_state: string}>>;
}

export class StateMachineHttpError extends Error implements StateMachineResponse {
  constructor(public status: number, public data: unknown, public headers: AxiosResponse["headers"]) {
    super(`State machine request failed with HTTP ${status}`);
    this.name = "StateMachineHttpError";
  }
}

export class StateMachineManager {
  appConfig: AppConfig;
  tokenGetter: TokenGetter;
  private axios: AxiosInstance;

  constructor(appConfig: AppConfig, tokenGetter: TokenGetter, axiosInstance: AxiosInstance) {
    this.appConfig = appConfig;
    this.tokenGetter = tokenGetter;
    this.axios = axiosInstance;
  }

  start(stateMachineId: string, request: StateMachineStartRequest): Promise<StateMachineResponse> {
    return this.request("/track/start/" + encodeURIComponent(stateMachineId), request);
  }

  event(typeName: string, objectStateId: string, eventName: string, attributes?: any): Promise<StateMachineResponse> {
    return this.request(
      "/track/event/" + encodeURIComponent(typeName) + "/" + encodeURIComponent(objectStateId) + "/" + encodeURIComponent(eventName),
      attributes || {}
    );
  }

  async getForObject(typeName: string, referenceId: string, stateMachineId?: string): Promise<StateMachineStateList> {
    const query: DaptinQueryFilter[] = [{column: "is_state_of_" + typeName, operator: "is", value: referenceId}];
    if (stateMachineId !== undefined) {
      query.push({column: typeName + "_smd", operator: "is", value: stateMachineId});
    }
    const response = await this.send("GET", "/api/" + encodeURIComponent(typeName + "_state"), undefined, {
      query: JSON.stringify(query)
    });
    return response.data as StateMachineStateList;
  }

  private async request(path: string, data: any): Promise<StateMachineResponse> {
    return this.toResponse(await this.send("POST", path, data));
  }

  private async send(method: "GET" | "POST", path: string, data?: any, params?: Record<string, string>): Promise<AxiosResponse> {
    try {
      return await this.axios({
        url: this.appConfig.getEndpoint() + path,
        method,
        headers: this.headers(),
        data,
        ...(params && {params})
      });
    } catch (error) {
      if (error?.response) {
        const {status, data, headers} = error.response;
        throw new StateMachineHttpError(status, data, headers);
      }
      throw error;
    }
  }

  private toResponse(response: AxiosResponse): StateMachineResponse {
    return {
      status: response.status,
      data: response.data,
      headers: response.headers
    };
  }

  private headers() {
    const headers = {
      "Content-Type": "application/json"
    };
    const token = this.tokenGetter.getToken();
    if (token) {
      headers["Authorization"] = "Bearer " + token;
    }
    return headers;
  }
}

export default StateMachineManager;
