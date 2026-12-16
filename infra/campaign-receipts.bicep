targetScope = 'resourceGroup'

resource topic 'Microsoft.EventGrid/systemTopics@2025-02-15' existing = {
  name: 'homix-campaign-acs-receipts'
}
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: 'sthomixmktf6ciz3au'
}

resource receipts 'Microsoft.EventGrid/systemTopics/eventSubscriptions@2025-02-15' = {
  parent: topic
  name: 'homix-campaign-acs-delivery'
  properties: {
    deliveryWithResourceIdentity: {
      identity: {
        type: 'SystemAssigned'
      }
      destination: {
        endpointType: 'StorageQueue'
        properties: {
          resourceId: storage.id
          queueName: 'homix-campaign-acs-events'
          queueMessageTimeToLiveInSeconds: 604800
        }
      }
    }
    filter: {
      includedEventTypes: [
        'Microsoft.Communication.EmailDeliveryReportReceived'
        'Microsoft.Communication.EmailEngagementTrackingReportReceived'
      ]
    }
    eventDeliverySchema: 'EventGridSchema'
    retryPolicy: {
      maxDeliveryAttempts: 30
      eventTimeToLiveInMinutes: 1440
    }
  }
}
