import type { IExecuteFunctions, IDataObject, INodePropertyOptions } from 'n8n-workflow';
import { buildFetchRequest } from '../contracts/requests';
import { parallelApiRequest } from '../transport/ParallelApi';

export const description: INodePropertyOptions = {
	name: 'Web Fetch',
	value: 'webFetch',
	description: 'Read selected web pages or PDFs with the Parallel Extract API',
	action: 'Web Fetch',
};

export async function execute(context: IExecuteFunctions, itemIndex: number): Promise<IDataObject> {
	const fields = context.getNodeParameter('fetchAdditionalFields', itemIndex, {}) as IDataObject;
	const body = buildFetchRequest({
		urls: context.getNodeParameter('fetchUrls', itemIndex) as string,
		objective: fields.objective as string | undefined,
		searchQueries: fields.searchQueries as string | undefined,
		sessionId: fields.sessionId as string | undefined,
	});
	return await parallelApiRequest(context, 'POST', '/v1/extract', body);
}
